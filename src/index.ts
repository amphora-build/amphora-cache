export interface Env {
  CACHE_BUCKET: R2Bucket;
  MERGE_TOKEN?: string;
  REMOTE_DISABLED?: string;
  SUBMIT_DISABLED?: string;
  /**
   * JSON object mapping Ed25519 `keyId` -> public key (SPKI PEM, SPKI base64, raw 32-byte hex, or raw 32-byte base64).
   * Used to verify Ed25519 signatures on `/internal/*` publishes before writing to R2.
   */
  SIGNING_PUBLIC_KEYS?: string;
  /** Optional single Ed25519 public key fallback paired with `SIGNING_KEY_ID` (default `amphora-cache-2026-12`). */
  SIGNING_PUBLIC_KEY?: string;
  SIGNING_KEY_ID?: string;
}

export interface PoolMeta {
  gameId: string;
  bucket: string;
  sha256: string;
  size: number;
  updatedAt: string;
  submissions: number;
  exeName?: string;
  signature?: string;
  keyId?: string;
}

export interface BucketIndex {
  format: 1;
  bucket: string;
  updatedAt: string;
  games: Record<
    string,
    {
      sha256: string;
      size: number;
      updatedAt: string;
      exeName?: string;
      signature?: string;
      keyId?: string;
    }
  >;
}

interface PoolSigning {
  updatedAt?: string;
  signature?: string;
  keyId?: string;
}

// Valve Fossilize archive magic: 0x81 "FOSSILIZEDB" (12 bytes) + 4-byte version.
const FOZ_MAGIC = new Uint8Array([
  0x81, 0x46, 0x4f, 0x53, 0x53, 0x49, 0x4c, 0x49, 0x5a, 0x45, 0x44, 0x42,
]);
const MIN_FOZ_BYTES = 64;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024; // <= 16 MiB allowed without X-Content-Sha256 (in-memory fallback)
const MAX_SUBMIT_BYTES = 95 * 1024 * 1024; // 95 MiB per incremental upload (< 100 MiB CF Free/Pro HTTP limit)
const MAX_POOL_SINGLE_PUT_BYTES = 95 * 1024 * 1024; // 95 MiB single PUT; larger pools use R2 multipart endpoints
const MAX_POOL_BYTES = 256 * 1024 * 1024; // 256 MiB merged pool cap per game (via R2 multipart upload)
const MAX_MULTIPART_PART_BYTES = 80 * 1024 * 1024; // 80 MiB max per multipart chunk (< 100 MiB CF HTTP limit)
const MAX_INBOX_PER_GAME = 10;
const MAX_GLOBAL_INBOX_FILES = 500;
const MAX_GLOBAL_INBOX_BYTES = 1536 * 1024 * 1024; // 1.5 GiB inbox cap (auto-expires in 7d)
const RATE_LIMIT_PER_HOUR = 15;

const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;
const GAME_ID_RE = /^[0-9a-f]{16,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SIGNATURE_RE = /^[0-9a-f]{128}$/; // 64-byte Ed25519 signature, lowercase hex
const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const DEFAULT_SIGNING_KEY_ID = "amphora-cache-2026-12";
const ED25519_RAW_PUBKEY_BYTES = 32;
const ED25519_SPKI_PUBKEY_BYTES = 44;
// ASN.1 SPKI prefix for Ed25519 (OID 1.3.101.112): 30 2a 30 05 06 03 2b 65 70 03 21 00
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);
const MAX_INDEX_WRITE_RETRIES = 5;

export class PoolIndexConflictError extends Error {
  constructor(bucket: string) {
    super(`concurrent index.json update conflict for bucket ${bucket}`);
    this.name = "PoolIndexConflictError";
  }
}

async function readMagicPrefixAndBuildStream(
  body: ReadableStream<Uint8Array>,
  expectedLength: number,
): Promise<{ ok: true; stream: ReadableStream<Uint8Array> } | { ok: false; reason: "bad_magic" | "too_small" }> {
  const reader = body.getReader();
  const prefixChunks: Uint8Array[] = [];
  let prefixLen = 0;
  let doneEarly = false;

  while (prefixLen < FOZ_MAGIC.length + 4) {
    const { done, value } = await reader.read();
    if (done) {
      doneEarly = true;
      break;
    }
    if (value && value.byteLength > 0) {
      prefixChunks.push(value);
      prefixLen += value.byteLength;
    }
  }

  if (prefixLen < FOZ_MAGIC.length + 4) {
    await reader.cancel().catch(() => {});
    return { ok: false, reason: "too_small" };
  }

  const head = new Uint8Array(FOZ_MAGIC.length + 4);
  let offset = 0;
  for (const chunk of prefixChunks) {
    const take = Math.min(chunk.byteLength, head.byteLength - offset);
    head.set(chunk.subarray(0, take), offset);
    offset += take;
    if (offset >= head.byteLength) break;
  }
  if (!hasFozMagic(head)) {
    await reader.cancel().catch(() => {});
    return { ok: false, reason: "bad_magic" };
  }

  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of prefixChunks) {
        controller.enqueue(chunk);
      }
      if (doneEarly) {
        controller.close();
      }
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) {
        controller.enqueue(value);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });

  if (typeof FixedLengthStream !== "undefined") {
    const fls = new FixedLengthStream(expectedLength);
    void source.pipeTo(fls.writable).catch(() => {});
    return { ok: true, stream: fls.readable };
  }
  return { ok: true, stream: source };
}

export function hasFozMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < FOZ_MAGIC.length + 4) return false;
  for (let i = 0; i < FOZ_MAGIC.length; i++) {
    if (bytes[i] !== FOZ_MAGIC[i]) return false;
  }
  return true;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function sanitizeHeader(val: string | null, maxLen = 96): string | undefined {
  if (!val) return undefined;
  const clean = val.replace(/[^\x20-\x7e]/g, "").trim().slice(0, maxLen);
  return clean.length > 0 ? clean : undefined;
}

// Validates merger-supplied signing fields. Ed25519 signs
// "amphora-foz-v1\n{bucket}\n{gameId}\n{sha256}\n{size}\n{updatedAt}", so updatedAt is stored verbatim.
function parsePoolSigning(raw: {
  updatedAt?: unknown;
  signature?: unknown;
  keyId?: unknown;
}): { ok: true; value: PoolSigning } | { ok: false; error: string } {
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : undefined);
  const updatedAt = str(raw.updatedAt);
  const signature = str(raw.signature)?.toLowerCase();
  const keyId = str(raw.keyId);
  if (updatedAt && (updatedAt.length > 40 || !ISO_8601_RE.test(updatedAt) || Number.isNaN(Date.parse(updatedAt)))) {
    return { ok: false, error: "invalid updatedAt" };
  }
  if (!signature && !keyId) return { ok: true, value: { updatedAt } };
  if (!signature || !SIGNATURE_RE.test(signature)) return { ok: false, error: "invalid signature" };
  if (!keyId || !KEY_ID_RE.test(keyId)) return { ok: false, error: "invalid keyId" };
  if (!updatedAt) return { ok: false, error: "updatedAt required with signature" };
  return { ok: true, value: { updatedAt, signature, keyId } };
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array | null {
  const normalized = b64.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  if (normalized.length === 0) return null;
  const mod = normalized.length % 4;
  if (mod === 1) return null;
  const padded = mod === 0 ? normalized : normalized + "=".repeat(4 - mod);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) return null;
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function hasPrefix(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

async function importEd25519PublicKey(encoded: string): Promise<CryptoKey | null> {
  const trimmed = encoded.trim();
  if (!trimmed) return null;

  const pemNormalized = trimmed.includes("\\n") && !trimmed.includes("\n") ? trimmed.replace(/\\n/g, "\n") : trimmed;
  let format: "spki" | "raw";
  let keyBytes: Uint8Array | null;

  if (pemNormalized.includes("-----BEGIN PUBLIC KEY-----")) {
    const body = pemNormalized
      .replace(/-----BEGIN PUBLIC KEY-----/g, "")
      .replace(/-----END PUBLIC KEY-----/g, "")
      .replace(/\s+/g, "");
    keyBytes = base64ToBytes(body);
    if (!keyBytes || keyBytes.byteLength !== ED25519_SPKI_PUBKEY_BYTES || !hasPrefix(keyBytes, ED25519_SPKI_PREFIX)) {
      return null;
    }
    format = "spki";
  } else if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBytes = hexToBytes(trimmed);
    format = "raw";
  } else {
    keyBytes = base64ToBytes(trimmed);
    if (!keyBytes) return null;
    if (keyBytes.byteLength === ED25519_RAW_PUBKEY_BYTES) {
      format = "raw";
    } else if (keyBytes.byteLength === ED25519_SPKI_PUBKEY_BYTES && hasPrefix(keyBytes, ED25519_SPKI_PREFIX)) {
      format = "spki";
    } else {
      return null;
    }
  }

  if (!keyBytes) return null;
  try {
    return await crypto.subtle.importKey(format, keyBytes, { name: "Ed25519" }, false, ["verify"]);
  } catch {
    return null;
  }
}

function resolveSigningPublicKeys(
  env: Env,
): { ok: true; keys: Record<string, string> } | { ok: false; status: number; error: string } {
  const keys: Record<string, string> = Object.create(null);

  const singleKey = env.SIGNING_PUBLIC_KEY?.trim();
  if (singleKey) {
    const singleKeyId = env.SIGNING_KEY_ID?.trim() || DEFAULT_SIGNING_KEY_ID;
    if (!KEY_ID_RE.test(singleKeyId)) {
      return { ok: false, status: 503, error: "invalid signing public key configuration" };
    }
    keys[singleKeyId] = singleKey;
  }

  const rawMap = env.SIGNING_PUBLIC_KEYS?.trim();
  if (rawMap) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMap);
    } catch {
      return { ok: false, status: 503, error: "invalid signing public key configuration" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 503, error: "invalid signing public key configuration" };
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!KEY_ID_RE.test(k) || typeof v !== "string" || !v.trim()) {
        return { ok: false, status: 503, error: "invalid signing public key configuration" };
      }
      keys[k] = v.trim();
    }
  }

  if (Object.keys(keys).length === 0) {
    return { ok: false, status: 503, error: "signing public keys not configured" };
  }
  return { ok: true, keys };
}

export function canonicalPoolMessage(
  bucket: string,
  gameId: string,
  sha256: string,
  size: number,
  updatedAt: string,
): Uint8Array {
  return new TextEncoder().encode(`amphora-foz-v1\n${bucket}\n${gameId}\n${sha256.toLowerCase()}\n${size}\n${updatedAt}`);
}

export function canonicalFixesMessage(
  format: number,
  sha256: string,
  size: number,
  updatedAt: string,
): Uint8Array {
  return new TextEncoder().encode(`amphora-fixes-v1\n${format}\n${sha256.toLowerCase()}\n${size}\n${updatedAt}`);
}

export function canonicalRuntimeMessage(
  protocol: number,
  format: number,
  sha256: string,
  size: number,
  updatedAt: string,
): Uint8Array {
  return new TextEncoder().encode(`amphora-runtime-v1\n${protocol}\n${format}\n${sha256.toLowerCase()}\n${size}\n${updatedAt}`);
}

export async function verifyEd25519Signature(
  env: Env,
  keyId: string,
  signatureHex: string,
  message: Uint8Array,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const configured = resolveSigningPublicKeys(env);
  if (!configured.ok) return configured;

  const encodedPub = Object.prototype.hasOwnProperty.call(configured.keys, keyId) ? configured.keys[keyId] : undefined;
  if (!encodedPub) {
    return { ok: false, status: 403, error: "unknown signing keyId" };
  }

  const pubKey = await importEd25519PublicKey(encodedPub);
  if (!pubKey) {
    return { ok: false, status: 503, error: "invalid signing public key configuration" };
  }

  const sigBytes = hexToBytes(signatureHex);
  if (!sigBytes || sigBytes.byteLength !== 64) {
    return { ok: false, status: 400, error: "invalid signature" };
  }

  const valid = await crypto.subtle.verify({ name: "Ed25519" }, pubKey, sigBytes, message);
  if (!valid) {
    return { ok: false, status: 403, error: "invalid ed25519 signature" };
  }
  return { ok: true };
}

async function readPoolMeta(env: Env, bucket: string, gameId: string): Promise<Partial<PoolMeta> | undefined> {
  const obj = await env.CACHE_BUCKET.get(`pool/foz/${bucket}/${gameId}.meta.json`);
  return obj ? ((await obj.json()) as Partial<PoolMeta>) : undefined;
}

// Persists pool meta.json and mirrors it (incl. signature/keyId) into the per-bucket index.json.
// Uses R2 conditional puts (etagMatches / etagDoesNotMatch: "*") with bounded retries so concurrent
// updates to the same bucket never silently drop pool entries.
export async function writePoolMeta(env: Env, meta: PoolMeta): Promise<void> {
  const { bucket, gameId } = meta;
  const jsonMeta = { httpMetadata: { contentType: "application/json; charset=utf-8" } };
  await env.CACHE_BUCKET.put(`pool/foz/${bucket}/${gameId}.meta.json`, JSON.stringify(meta, null, 2), jsonMeta);

  const indexKey = `pool/foz/${bucket}/index.json`;
  const gameEntry = {
    sha256: meta.sha256,
    size: meta.size,
    updatedAt: meta.updatedAt,
    ...(meta.exeName ? { exeName: meta.exeName } : {}),
    ...(meta.signature && meta.keyId ? { signature: meta.signature, keyId: meta.keyId } : {}),
  };

  for (let attempt = 0; attempt <= MAX_INDEX_WRITE_RETRIES; attempt++) {
    const prevIndexObj = await env.CACHE_BUCKET.get(indexKey);
    const now = new Date().toISOString();
    const index: BucketIndex = prevIndexObj
      ? ((await prevIndexObj.json()) as BucketIndex)
      : { format: 1, bucket, updatedAt: now, games: {} };
    index.updatedAt = now;
    index.games[gameId] = gameEntry;

    const onlyIf: R2Conditional = prevIndexObj
      ? { etagMatches: prevIndexObj.etag }
      : { etagDoesNotMatch: "*" };
    const written = await env.CACHE_BUCKET.put(indexKey, JSON.stringify(index, null, 2), {
      ...jsonMeta,
      onlyIf,
    });
    if (written !== null) {
      return;
    }
  }
  throw new PoolIndexConflictError(bucket);
}

function isFlagEnabled(val: string | undefined): boolean {
  return val?.trim().toLowerCase() === "true" || val?.trim() === "1";
}

function logEvent(request: Request, startedAt: number, fields: Record<string, unknown>): void {
  const cf = (request as Request & { cf?: { country?: string; colo?: string } }).cf;
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    method: request.method,
    path: new URL(request.url).pathname,
    durationMs: Date.now() - startedAt,
    ...(cf?.country ? { country: cf.country } : {}),
    ...(cf?.colo ? { colo: cf.colo } : {}),
    ...fields,
  };
  console.log(JSON.stringify(entry));
}

function requireMergeAuth(request: Request, env: Env): Response | null {
  const expected = env.MERGE_TOKEN?.trim();
  if (!expected) {
    return json({ error: "merger auth not configured" }, 503);
  }
  const auth = request.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) {
    return json({ error: "unauthorized" }, 401);
  }
  const provided = auth.slice("Bearer ".length).trim();
  if (!timingSafeEqual(provided, expected)) {
    return json({ error: "forbidden" }, 403);
  }
  return null;
}

async function checkRateLimit(request: Request): Promise<boolean> {
  if (typeof caches === "undefined" || !("default" in caches)) return true;
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  const hourBucket = Math.floor(Date.now() / 3_600_000);
  const cacheKey = new Request(`https://ratelimit.internal/${encodeURIComponent(ip)}/${hourBucket}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  const count = hit ? Number(await hit.text()) || 0 : 0;
  if (count >= RATE_LIMIT_PER_HOUR) return false;
  await cache.put(
    cacheKey,
    new Response(String(count + 1), {
      headers: { "Cache-Control": "public, max-age=3600" },
    }),
  );
  return true;
}

async function measurePrefix(
  bucket: R2Bucket,
  prefix: string,
  limit: number,
): Promise<{ count: number; bytes: number }> {
  let count = 0;
  let bytes = 0;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: Math.min(500, limit - count) });
    for (const o of page.objects) {
      count++;
      bytes += o.size;
    }
    cursor = page.truncated && count < limit ? page.cursor : undefined;
  } while (cursor);
  return { count, bytes };
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const startedAt = Date.now();
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "GET" && (path === "/" || path === "/health")) {
    const res = json({
      ok: true,
      service: "amphora-cache",
      version: 1,
      remoteDisabled: isFlagEnabled(env.REMOTE_DISABLED),
      submitDisabled: isFlagEnabled(env.SUBMIT_DISABLED),
      endpoints: {
        index: "/v1/foz/:bucket/index.json",
        meta: "/v1/foz/:bucket/:gameId.meta.json",
        download: "/v1/foz/:bucket/:gameId.foz",
        submit: "POST /v1/foz/:bucket/:gameId/submit",
        fixesMeta: "/v1/fixes/v1.meta.json",
        fixesBundle: "/v1/fixes/v1.json",
        runtimeMeta: "/v1/runtime/p:protocol.meta.json",
        runtimeManifest: "/v1/runtime/p:protocol.json",
      },
    });
    logEvent(request, startedAt, { event: "health", status: 200 });
    return res;
  }

  // Server-side kill switch for all public /v1/* endpoints
  if (path.startsWith("/v1/") && isFlagEnabled(env.REMOTE_DISABLED)) {
    logEvent(request, startedAt, { event: "remote_disabled", status: 503 });
    return json({ error: "remote cache disabled" }, 503, { "Cache-Control": "no-store" });
  }

  // Edge Cache lookup for public GET /v1/foz/*, /v1/fixes/*, and /v1/runtime/*
  const isCacheableGet =
    method === "GET" &&
    (path.startsWith("/v1/foz/") || path.startsWith("/v1/fixes/") || path.startsWith("/v1/runtime/"));
  const edgeCache = isCacheableGet && typeof caches !== "undefined" && "default" in caches ? caches.default : null;
  const bypassEdgeCache = (request.headers.get("Cache-Control") ?? "").includes("no-cache");
  if (edgeCache && !bypassEdgeCache && !request.headers.get("If-None-Match")) {
    const cached = await edgeCache.match(request);
    if (cached) {
      logEvent(request, startedAt, { event: "edge_cache_hit", status: cached.status });
      return cached;
    }
  }

  // Public GET/HEAD /v1/runtime/p:protocol.meta.json and /v1/runtime/p:protocol.json
  const runtimeMatch = path.match(/^\/v1\/runtime\/p([1-9][0-9]{0,2})(\.meta)?\.json$/);
  if (runtimeMatch && (method === "GET" || method === "HEAD")) {
    const protocol = Number(runtimeMatch[1]);
    const isMeta = Boolean(runtimeMatch[2]);
    const key = isMeta ? `runtime/p${protocol}.meta.json` : `runtime/p${protocol}.json`;
    const obj = method === "HEAD" ? await env.CACHE_BUCKET.head(key) : await env.CACHE_BUCKET.get(key);
    if (!obj) {
      logEvent(request, startedAt, {
        event: isMeta ? "runtime_meta" : "runtime_manifest",
        protocol,
        status: 404,
        hit: false,
      });
      return json({ error: "not found" }, 404, { "Cache-Control": "public, max-age=60" });
    }
    const sha = obj.customMetadata?.sha256;
    const etag = !isMeta && sha ? `"${sha}"` : obj.httpEtag;
    const requestedSha = url.searchParams.get("sha")?.trim().toLowerCase();
    const isImmutableFetch = !isMeta && Boolean(sha && requestedSha && requestedSha === sha);
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      // Keep mutable .meta.json and .json on the same short TTL so edge cache never pairs fresh meta with a stale body.
      "Cache-Control": isImmutableFetch ? "public, max-age=3600, s-maxage=86400, immutable" : "public, max-age=60, s-maxage=60",
      ETag: etag,
      ...(sha ? { "X-Content-Sha256": sha } : {}),
    };
    if (request.headers.get("If-None-Match") === etag) {
      logEvent(request, startedAt, {
        event: isMeta ? "runtime_meta" : "runtime_manifest",
        protocol,
        status: 304,
        hit: true,
      });
      return new Response(null, { status: 304, headers });
    }
    logEvent(request, startedAt, {
      event: isMeta ? "runtime_meta" : "runtime_manifest",
      protocol,
      status: 200,
      hit: true,
      bytes: obj.size,
    });
    const body = method === "HEAD" ? null : (obj as R2ObjectBody).body;
    const res = new Response(body, { status: 200, headers });
    if (edgeCache) await edgeCache.put(request, res.clone());
    return res;
  }

  // Public GET/HEAD /v1/fixes/v1.meta.json and /v1/fixes/v1.json
  if ((path === "/v1/fixes/v1.meta.json" || path === "/v1/fixes/v1.json") && (method === "GET" || method === "HEAD")) {
    const isMeta = path.endsWith(".meta.json");
    const key = isMeta ? "fixes/v1.meta.json" : "fixes/v1.json";
    const obj = method === "HEAD" ? await env.CACHE_BUCKET.head(key) : await env.CACHE_BUCKET.get(key);
    if (!obj) {
      logEvent(request, startedAt, { event: isMeta ? "fixes_meta" : "fixes_bundle", status: 404, hit: false });
      return json({ error: "not found" }, 404, { "Cache-Control": "public, max-age=60" });
    }
    const sha = obj.customMetadata?.sha256;
    const etag = !isMeta && sha ? `"${sha}"` : obj.httpEtag;
    const requestedSha = url.searchParams.get("sha")?.trim().toLowerCase();
    const isImmutableFetch = !isMeta && Boolean(sha && requestedSha && requestedSha === sha);
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      // Keep mutable .meta.json and .json on the same short TTL so edge cache never pairs fresh meta with a stale body.
      "Cache-Control": isImmutableFetch ? "public, max-age=3600, s-maxage=86400, immutable" : "public, max-age=60, s-maxage=60",
      ETag: etag,
      ...(sha ? { "X-Content-Sha256": sha } : {}),
    };
    if (request.headers.get("If-None-Match") === etag) {
      logEvent(request, startedAt, { event: isMeta ? "fixes_meta" : "fixes_bundle", status: 304, hit: true });
      return new Response(null, { status: 304, headers });
    }
    logEvent(request, startedAt, {
      event: isMeta ? "fixes_meta" : "fixes_bundle",
      status: 200,
      hit: true,
      bytes: obj.size,
    });
    const body = method === "HEAD" ? null : (obj as R2ObjectBody).body;
    const res = new Response(body, { status: 200, headers });
    if (edgeCache) await edgeCache.put(request, res.clone());
    return res;
  }

  // Public GET /v1/foz/:bucket/index.json
  const indexMatch = path.match(/^\/v1\/foz\/([^/]+)\/index\.json$/);
  if (indexMatch && (method === "GET" || method === "HEAD")) {
    const bucket = indexMatch[1];
    if (!BUCKET_RE.test(bucket)) {
      logEvent(request, startedAt, { event: "index", bucket, status: 400, reason: "invalid_bucket" });
      return json({ error: "invalid bucket" }, 400);
    }
    const obj = await env.CACHE_BUCKET.get(`pool/foz/${bucket}/index.json`);
    if (!obj) {
      const empty: BucketIndex = { format: 1, bucket, updatedAt: new Date(0).toISOString(), games: {} };
      logEvent(request, startedAt, { event: "index", bucket, status: 200, hit: false });
      return json(empty, 200, { "Cache-Control": "public, max-age=60, s-maxage=120" });
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=300",
      ETag: obj.httpEtag,
    };
    if (request.headers.get("If-None-Match") === obj.httpEtag) {
      logEvent(request, startedAt, { event: "index", bucket, status: 304, hit: true });
      return new Response(null, { status: 304, headers });
    }
    logEvent(request, startedAt, { event: "index", bucket, status: 200, hit: true, bytes: obj.size });
    const res = new Response(method === "HEAD" ? null : obj.body, { status: 200, headers });
    if (edgeCache) await edgeCache.put(request, res.clone());
    return res;
  }

  // Public GET /v1/foz/:bucket/:gameId.meta.json
  const metaMatch = path.match(/^\/v1\/foz\/([^/]+)\/([^/]+)\.meta\.json$/);
  if (metaMatch && (method === "GET" || method === "HEAD")) {
    const [, bucket, gameId] = metaMatch;
    if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
      logEvent(request, startedAt, { event: "meta", bucket, gameId, status: 400, reason: "invalid_params" });
      return json({ error: "invalid bucket or gameId" }, 400);
    }
    const obj = await env.CACHE_BUCKET.get(`pool/foz/${bucket}/${gameId}.meta.json`);
    if (!obj) {
      logEvent(request, startedAt, { event: "meta", bucket, gameId: gameId.slice(0, 16), status: 404, hit: false });
      return json({ error: "not found" }, 404, { "Cache-Control": "public, max-age=60" });
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=300",
      ETag: obj.httpEtag,
    };
    if (request.headers.get("If-None-Match") === obj.httpEtag) {
      logEvent(request, startedAt, { event: "meta", bucket, gameId: gameId.slice(0, 16), status: 304, hit: true });
      return new Response(null, { status: 304, headers });
    }
    logEvent(request, startedAt, {
      event: "meta",
      bucket,
      gameId: gameId.slice(0, 16),
      status: 200,
      hit: true,
      bytes: obj.size,
    });
    const res = new Response(method === "HEAD" ? null : obj.body, { status: 200, headers });
    if (edgeCache) await edgeCache.put(request, res.clone());
    return res;
  }

  // Public GET/HEAD /v1/foz/:bucket/:gameId.foz
  const fozMatch = path.match(/^\/v1\/foz\/([^/]+)\/([^/]+)\.foz$/);
  if (fozMatch && (method === "GET" || method === "HEAD")) {
    const [, bucket, gameId] = fozMatch;
    if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
      logEvent(request, startedAt, { event: "download", bucket, gameId, status: 400, reason: "invalid_params" });
      return json({ error: "invalid bucket or gameId" }, 400);
    }
    const key = `pool/foz/${bucket}/${gameId}.foz`;
    const obj = method === "HEAD" ? await env.CACHE_BUCKET.head(key) : await env.CACHE_BUCKET.get(key);
    if (!obj) {
      logEvent(request, startedAt, { event: "download", bucket, gameId: gameId.slice(0, 16), status: 404, hit: false });
      return json({ error: "not found" }, 404, { "Cache-Control": "public, max-age=60" });
    }
    const sha = obj.customMetadata?.sha256;
    const etag = sha ? `"${sha}"` : obj.httpEtag;
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(obj.size),
      "Cache-Control": "public, max-age=3600, s-maxage=86400",
      ETag: etag,
    };
    if (sha) headers["X-Content-Sha256"] = sha;
    if (request.headers.get("If-None-Match") === etag) {
      logEvent(request, startedAt, {
        event: "download",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 304,
        sha256: sha?.slice(0, 12),
      });
      return new Response(null, { status: 304, headers });
    }
    const body = method === "HEAD" ? null : (obj as R2ObjectBody).body;
    logEvent(request, startedAt, {
      event: "download",
      bucket,
      gameId: gameId.slice(0, 16),
      status: 200,
      bytes: obj.size,
      sha256: sha?.slice(0, 12),
      exeName: obj.customMetadata?.exeName,
    });
    const res = new Response(body, { status: 200, headers });
    if (edgeCache) await edgeCache.put(request, res.clone());
    return res;
  }

  // Public POST /v1/foz/:bucket/:gameId/submit
  const submitMatch = path.match(/^\/v1\/foz\/([^/]+)\/([^/]+)\/submit$/);
  if (submitMatch && method === "POST") {
    const [, bucket, gameId] = submitMatch;
    if (isFlagEnabled(env.SUBMIT_DISABLED)) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 503,
        reason: "submit_disabled",
      });
      return json({ error: "submissions paused" }, 503, { "Cache-Control": "no-store" });
    }
    if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
      logEvent(request, startedAt, { event: "submit", bucket, gameId, status: 400, reason: "invalid_params" });
      return json({ error: "invalid bucket or gameId" }, 400);
    }
    const allowed = await checkRateLimit(request);
    if (!allowed) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 429,
        reason: "rate_limited",
      });
      return json({ error: "rate limit exceeded" }, 429);
    }

    const declaredLenRaw = request.headers.get("Content-Length");
    const declaredLen = declaredLenRaw !== null ? Number(declaredLenRaw) : 0;
    if (declaredLen > MAX_SUBMIT_BYTES) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 413,
        bytes: declaredLen,
        reason: "too_large",
      });
      return json({ error: "payload too large", maxBytes: MAX_SUBMIT_BYTES }, 413);
    }

    const exeName = sanitizeHeader(request.headers.get("X-Amphora-Exe"));
    const device =
      sanitizeHeader(request.headers.get("X-Amphora-Device")) ?? sanitizeHeader(request.headers.get("X-Amphora-Gpu"));
    const runtime = sanitizeHeader(request.headers.get("X-Amphora-Runtime"));
    const declaredShaRaw = request.headers.get("X-Content-Sha256")?.trim().toLowerCase() ?? "";
    const hasDeclaredSha = SHA256_RE.test(declaredShaRaw);

    // Zero-buffering streaming path when client provides valid X-Content-Sha256 + Content-Length
    if (hasDeclaredSha && declaredLen >= MIN_FOZ_BYTES && Number.isSafeInteger(declaredLen) && request.body) {
      const sha = declaredShaRaw;
      const poolMetaObj = await env.CACHE_BUCKET.get(`pool/foz/${bucket}/${gameId}.meta.json`);
      if (poolMetaObj) {
        const meta = (await poolMetaObj.json()) as Partial<PoolMeta>;
        if (meta.sha256 === sha) {
          logEvent(request, startedAt, {
            event: "submit",
            bucket,
            gameId: gameId.slice(0, 16),
            status: 200,
            result: "duplicate_pool",
            bytes: declaredLen,
            sha256: sha.slice(0, 12),
            exeName,
            device,
          });
          return json({ status: "duplicate", sha256: sha, size: declaredLen }, 200);
        }
      }

      const inboxPrefix = `inbox/foz/${bucket}/${gameId}/`;
      const inboxKey = `${inboxPrefix}${sha}.foz`;
      const existingInbox = await env.CACHE_BUCKET.head(inboxKey);
      if (existingInbox) {
        logEvent(request, startedAt, {
          event: "submit",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 200,
          result: "duplicate_inbox",
          bytes: declaredLen,
          sha256: sha.slice(0, 12),
          exeName,
          device,
        });
        return json({ status: "duplicate", sha256: sha, size: declaredLen }, 200);
      }

      const pendingGame = await env.CACHE_BUCKET.list({ prefix: inboxPrefix, limit: MAX_INBOX_PER_GAME });
      if (pendingGame.objects.length >= MAX_INBOX_PER_GAME) {
        logEvent(request, startedAt, {
          event: "submit",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 429,
          reason: "game_inbox_full",
        });
        return json({ error: "game inbox full, try later" }, 429);
      }

      const globalInbox = await measurePrefix(env.CACHE_BUCKET, "inbox/foz/", MAX_GLOBAL_INBOX_FILES + 1);
      if (
        globalInbox.count >= MAX_GLOBAL_INBOX_FILES ||
        globalInbox.bytes + declaredLen > MAX_GLOBAL_INBOX_BYTES
      ) {
        logEvent(request, startedAt, {
          event: "submit",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 503,
          reason: "global_inbox_full",
          globalInboxFiles: globalInbox.count,
          globalInboxBytes: globalInbox.bytes,
        });
        return json({ error: "inbox storage limit reached" }, 503, { "Cache-Control": "no-store" });
      }

      const checked = await readMagicPrefixAndBuildStream(request.body, declaredLen);
      if (!checked.ok) {
        logEvent(request, startedAt, {
          event: "submit",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 400,
          bytes: declaredLen,
          reason: checked.reason,
        });
        return json({ error: "invalid fossilize archive header" }, 400);
      }

      const customMetadata: Record<string, string> = {
        sha256: sha,
        size: String(declaredLen),
        submittedAt: new Date().toISOString(),
      };
      if (exeName) customMetadata.exeName = exeName;
      if (device) customMetadata.device = device;
      if (runtime) customMetadata.runtime = runtime;

      try {
        await env.CACHE_BUCKET.put(inboxKey, checked.stream, {
          sha256: sha,
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata,
        });
      } catch (err) {
        logEvent(request, startedAt, {
          event: "submit",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 400,
          bytes: declaredLen,
          reason: "stream_integrity_failed",
          error: err instanceof Error ? err.message : String(err),
        });
        return json({ error: "checksum or content-length mismatch" }, 400);
      }

      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 202,
        result: "accepted",
        streamed: true,
        bytes: declaredLen,
        sha256: sha.slice(0, 12),
        exeName,
        device,
        runtime,
      });
      return json({ status: "accepted", sha256: sha, size: declaredLen }, 202);
    }

    if (declaredLen > MAX_BUFFERED_BYTES) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 400,
        bytes: declaredLen,
        reason: "missing_sha256_for_large_upload",
      });
      return json({ error: "X-Content-Sha256 and Content-Length required for uploads over 16 MiB" }, 400);
    }

    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength < MIN_FOZ_BYTES) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 400,
        bytes: bytes.byteLength,
        reason: "too_small",
      });
      return json({ error: "payload too small" }, 400);
    }
    if (bytes.byteLength > MAX_BUFFERED_BYTES) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 413,
        bytes: bytes.byteLength,
        reason: "too_large",
      });
      return json({ error: "payload too large without X-Content-Sha256", maxBytes: MAX_SUBMIT_BYTES }, 413);
    }
    if (!hasFozMagic(bytes)) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 400,
        bytes: bytes.byteLength,
        reason: "bad_magic",
      });
      return json({ error: "invalid fossilize archive header" }, 400);
    }

    const sha = await sha256Hex(bytes);

    // Dedupe against existing published pool
    const poolMetaObj = await env.CACHE_BUCKET.get(`pool/foz/${bucket}/${gameId}.meta.json`);
    if (poolMetaObj) {
      const meta = (await poolMetaObj.json()) as Partial<PoolMeta>;
      if (meta.sha256 === sha) {
        logEvent(request, startedAt, {
          event: "submit",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 200,
          result: "duplicate_pool",
          bytes: bytes.byteLength,
          sha256: sha.slice(0, 12),
          exeName,
          device,
        });
        return json({ status: "duplicate", sha256: sha, size: bytes.byteLength }, 200);
      }
    }

    const inboxPrefix = `inbox/foz/${bucket}/${gameId}/`;
    const inboxKey = `${inboxPrefix}${sha}.foz`;
    const existingInbox = await env.CACHE_BUCKET.head(inboxKey);
    if (existingInbox) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 200,
        result: "duplicate_inbox",
        bytes: bytes.byteLength,
        sha256: sha.slice(0, 12),
        exeName,
        device,
      });
      return json({ status: "duplicate", sha256: sha, size: bytes.byteLength }, 200);
    }

    // Enforce per-game and global inbox caps (single cheap R2 list; total 8 GiB cap enforced by merger)
    const pendingGame = await env.CACHE_BUCKET.list({ prefix: inboxPrefix, limit: MAX_INBOX_PER_GAME });
    if (pendingGame.objects.length >= MAX_INBOX_PER_GAME) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 429,
        reason: "game_inbox_full",
      });
      return json({ error: "game inbox full, try later" }, 429);
    }

    const globalInbox = await measurePrefix(env.CACHE_BUCKET, "inbox/foz/", MAX_GLOBAL_INBOX_FILES + 1);
    if (
      globalInbox.count >= MAX_GLOBAL_INBOX_FILES ||
      globalInbox.bytes + bytes.byteLength > MAX_GLOBAL_INBOX_BYTES
    ) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 503,
        reason: "global_inbox_full",
        globalInboxFiles: globalInbox.count,
        globalInboxBytes: globalInbox.bytes,
      });
      return json({ error: "inbox storage limit reached" }, 503, { "Cache-Control": "no-store" });
    }

    const customMetadata: Record<string, string> = {
      sha256: sha,
      size: String(bytes.byteLength),
      submittedAt: new Date().toISOString(),
    };
    if (exeName) customMetadata.exeName = exeName;
    if (device) customMetadata.device = device;
    if (runtime) customMetadata.runtime = runtime;

    await env.CACHE_BUCKET.put(inboxKey, bytes, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata,
    });
    logEvent(request, startedAt, {
      event: "submit",
      bucket,
      gameId: gameId.slice(0, 16),
      status: 202,
      result: "accepted",
      bytes: bytes.byteLength,
      sha256: sha.slice(0, 12),
      exeName,
      device,
      runtime,
    });
    return json({ status: "accepted", sha256: sha, size: bytes.byteLength }, 202);
  }

  // Internal merger routes (protected by Bearer MERGE_TOKEN)
  if (path.startsWith("/internal/")) {
    const authErr = requireMergeAuth(request, env);
    if (authErr) {
      logEvent(request, startedAt, { event: "internal_auth_denied", status: authErr.status });
      return authErr;
    }

    if (method === "GET" && path === "/internal/stats") {
      const poolUsage = await measurePrefix(env.CACHE_BUCKET, "pool/foz/", 10_000);
      const inboxUsage = await measurePrefix(env.CACHE_BUCKET, "inbox/foz/", 1000);
      const stats = {
        poolObjects: poolUsage.count,
        poolBytes: poolUsage.bytes,
        pendingInbox: inboxUsage.count,
        pendingInboxBytes: inboxUsage.bytes,
        remoteDisabled: isFlagEnabled(env.REMOTE_DISABLED),
        submitDisabled: isFlagEnabled(env.SUBMIT_DISABLED),
      };
      logEvent(request, startedAt, { event: "internal_stats", status: 200, ...stats });
      return json(stats);
    }

    if (method === "GET" && path === "/internal/inbox") {
      const prefix = url.searchParams.get("prefix") ?? "inbox/foz/";
      if (!prefix.startsWith("inbox/")) return json({ error: "invalid prefix" }, 400);
      const objects: Array<{ key: string; size: number; customMetadata?: Record<string, string> }> = [];
      let cursor: string | undefined;
      do {
        const page = await env.CACHE_BUCKET.list({ prefix, cursor, limit: 500, include: ["customMetadata"] });
        for (const obj of page.objects) {
          objects.push({ key: obj.key, size: obj.size, customMetadata: obj.customMetadata });
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor && objects.length < 2000);
      return json({ count: objects.length, objects });
    }

    if (method === "GET" && path === "/internal/object") {
      const key = url.searchParams.get("key") ?? "";
      if (!key.startsWith("inbox/") && !key.startsWith("pool/")) {
        return json({ error: "invalid key" }, 400);
      }
      const obj = await env.CACHE_BUCKET.get(key);
      if (!obj) return json({ error: "not found" }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(obj.size),
        },
      });
    }

    // R2 Multipart Pool Upload (> 95 MiB up to 256 MiB, zero extra S3 credentials needed)
    const mpStartMatch = path.match(/^\/internal\/pool\/foz\/([^/]+)\/([^/]+)\/multipart\/start$/);
    if (mpStartMatch && method === "POST") {
      const [, bucket, gameId] = mpStartMatch;
      if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
        return json({ error: "invalid bucket or gameId" }, 400);
      }
      const exeName = sanitizeHeader(request.headers.get("X-Amphora-Exe"));
      const declaredSha = request.headers.get("X-Content-Sha256")?.trim().toLowerCase() ?? "";
      const signing = parsePoolSigning({ updatedAt: request.headers.get("X-Amphora-Updated-At") });
      if (!signing.ok) return json({ error: signing.error }, 400);
      const now = signing.value.updatedAt ?? new Date().toISOString();
      const upload = await env.CACHE_BUCKET.createMultipartUpload(`pool/foz/${bucket}/${gameId}.foz`, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: {
          ...(SHA256_RE.test(declaredSha) ? { sha256: declaredSha } : {}),
          updatedAt: now,
          ...(exeName ? { exeName } : {}),
        },
      });
      return json({ uploadId: upload.uploadId, key: upload.key }, 200);
    }

    const mpPartMatch = path.match(/^\/internal\/pool\/foz\/([^/]+)\/([^/]+)\/multipart\/part$/);
    if (mpPartMatch && method === "PUT") {
      const [, bucket, gameId] = mpPartMatch;
      if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
        return json({ error: "invalid bucket or gameId" }, 400);
      }
      const uploadId = url.searchParams.get("uploadId")?.trim() ?? "";
      const partNumber = Number(url.searchParams.get("partNumber") ?? "0");
      const declaredLen = Number(request.headers.get("Content-Length") ?? "0");
      if (!uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 100) {
        return json({ error: "invalid uploadId or partNumber" }, 400);
      }
      if (!Number.isSafeInteger(declaredLen) || declaredLen <= 0 || declaredLen > MAX_MULTIPART_PART_BYTES || !request.body) {
        return json({ error: "invalid part size", maxBytes: MAX_MULTIPART_PART_BYTES }, 400);
      }
      const key = `pool/foz/${bucket}/${gameId}.foz`;
      let stream: ReadableStream<Uint8Array>;
      if (partNumber === 1) {
        const checked = await readMagicPrefixAndBuildStream(request.body, declaredLen);
        if (!checked.ok) {
          return json({ error: "invalid pool archive header" }, 400);
        }
        stream = checked.stream;
      } else if (typeof FixedLengthStream !== "undefined") {
        const fls = new FixedLengthStream(declaredLen);
        void request.body.pipeTo(fls.writable).catch(() => {});
        stream = fls.readable;
      } else {
        stream = request.body;
      }
      const upload = env.CACHE_BUCKET.resumeMultipartUpload(key, uploadId);
      const uploaded = await upload.uploadPart(partNumber, stream);
      return json({ partNumber: uploaded.partNumber, etag: uploaded.etag }, 200);
    }

    const mpCompleteMatch = path.match(/^\/internal\/pool\/foz\/([^/]+)\/([^/]+)\/multipart\/complete$/);
    if (mpCompleteMatch && method === "POST") {
      const [, bucket, gameId] = mpCompleteMatch;
      if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
        return json({ error: "invalid bucket or gameId" }, 400);
      }
      const payload = (await request.json()) as {
        uploadId?: string;
        parts?: Array<{ partNumber: number; etag: string }>;
        sha256?: string;
        size?: number;
        exeName?: string;
        submissions?: number;
        updatedAt?: string;
        signature?: string;
        keyId?: string;
      };
      const uploadId = payload.uploadId?.trim() ?? "";
      const sha = payload.sha256?.trim().toLowerCase() ?? "";
      const size = Number(payload.size ?? 0);
      const parts = Array.isArray(payload.parts) ? payload.parts : [];
      if (!uploadId || !SHA256_RE.test(sha) || !Number.isSafeInteger(size) || size < MIN_FOZ_BYTES || size > MAX_POOL_BYTES || parts.length === 0) {
        return json({ error: "invalid multipart complete payload" }, 400);
      }
      const signing = parsePoolSigning(payload);
      if (!signing.ok) return json({ error: signing.error }, 400);
      if (signing.value.signature) {
        const verified = await verifyEd25519Signature(
          env,
          signing.value.keyId!,
          signing.value.signature,
          canonicalPoolMessage(bucket, gameId, sha, size, signing.value.updatedAt!),
        );
        if (!verified.ok) {
          logEvent(request, startedAt, {
            event: "internal_pool_publish",
            bucket,
            gameId: gameId.slice(0, 16),
            status: verified.status,
            multipart: true,
            reason: verified.error,
            keyId: signing.value.keyId,
          });
          return json({ error: verified.error }, verified.status);
        }
      }
      const key = `pool/foz/${bucket}/${gameId}.foz`;
      const upload = env.CACHE_BUCKET.resumeMultipartUpload(key, uploadId);
      const obj = await upload.complete(parts);
      if (obj.size !== size) {
        await env.CACHE_BUCKET.delete(key);
        return json({ error: "completed pool size mismatch", expected: size, actual: obj.size }, 400);
      }
      const exeName = sanitizeHeader(payload.exeName ?? null);
      const addedSubmissions = Math.max(1, Number(payload.submissions ?? 1) || 1);

      const prevMeta = await readPoolMeta(env, bucket, gameId);
      const meta: PoolMeta = {
        gameId,
        bucket,
        sha256: sha,
        size,
        updatedAt: signing.value.updatedAt ?? new Date().toISOString(),
        submissions: (prevMeta?.submissions ?? 0) + addedSubmissions,
        exeName: exeName ?? prevMeta?.exeName,
        signature: signing.value.signature,
        keyId: signing.value.keyId,
      };
      try {
        await writePoolMeta(env, meta);
      } catch (err) {
        if (err instanceof PoolIndexConflictError) {
          logEvent(request, startedAt, {
            event: "internal_pool_index_conflict",
            bucket,
            gameId: gameId.slice(0, 16),
            status: 409,
          });
          return json({ error: err.message }, 409);
        }
        throw err;
      }

      logEvent(request, startedAt, {
        event: "internal_pool_publish",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 200,
        multipart: true,
        parts: parts.length,
        bytes: size,
        submissions: meta.submissions,
        signed: Boolean(meta.signature),
        keyId: meta.keyId,
      });
      return json({ ok: true, meta }, 200);
    }

    // Re-sign an already-published pool without re-uploading its .foz bytes.
    const resignMatch = path.match(/^\/internal\/pool\/foz\/([^/]+)\/([^/]+)\/resign$/);
    if (resignMatch && method === "POST") {
      const [, bucket, gameId] = resignMatch;
      if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
        return json({ error: "invalid bucket or gameId" }, 400);
      }
      const payload = (await request.json().catch(() => ({}))) as {
        sha256?: unknown;
        size?: unknown;
        updatedAt?: unknown;
        signature?: unknown;
        keyId?: unknown;
      };
      const sha = typeof payload.sha256 === "string" ? payload.sha256.trim().toLowerCase() : "";
      const size = typeof payload.size === "number" ? payload.size : NaN;
      const signing = parsePoolSigning(payload);
      if (!SHA256_RE.test(sha) || !Number.isSafeInteger(size)) {
        return json({ error: "invalid resign payload" }, 400);
      }
      if (!signing.ok) return json({ error: signing.error }, 400);
      if (!signing.value.signature) return json({ error: "signature and keyId required" }, 400);

      const prevMeta = await readPoolMeta(env, bucket, gameId);
      const poolObj = await env.CACHE_BUCKET.head(`pool/foz/${bucket}/${gameId}.foz`);
      if (!prevMeta || !poolObj) return json({ error: "pool not found" }, 404);
      const objSha = poolObj.customMetadata?.sha256;
      if (prevMeta.sha256 !== sha || prevMeta.size !== size || poolObj.size !== size || (objSha && objSha !== sha)) {
        logEvent(request, startedAt, {
          event: "internal_pool_resign",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 409,
          reason: "pool_mismatch",
        });
        return json(
          { error: "sha256/size do not match published pool", expected: { sha256: prevMeta.sha256, size: prevMeta.size } },
          409,
        );
      }
      const verified = await verifyEd25519Signature(
        env,
        signing.value.keyId!,
        signing.value.signature,
        canonicalPoolMessage(bucket, gameId, sha, size, signing.value.updatedAt!),
      );
      if (!verified.ok) {
        logEvent(request, startedAt, {
          event: "internal_pool_resign",
          bucket,
          gameId: gameId.slice(0, 16),
          status: verified.status,
          reason: verified.error,
          keyId: signing.value.keyId,
        });
        return json({ error: verified.error }, verified.status);
      }
      const meta: PoolMeta = {
        gameId,
        bucket,
        sha256: sha,
        size,
        updatedAt: signing.value.updatedAt!,
        submissions: prevMeta.submissions ?? 0,
        exeName: prevMeta.exeName,
        signature: signing.value.signature,
        keyId: signing.value.keyId,
      };
      try {
        await writePoolMeta(env, meta);
      } catch (err) {
        if (err instanceof PoolIndexConflictError) {
          logEvent(request, startedAt, {
            event: "internal_pool_index_conflict",
            bucket,
            gameId: gameId.slice(0, 16),
            status: 409,
          });
          return json({ error: err.message }, 409);
        }
        throw err;
      }
      logEvent(request, startedAt, {
        event: "internal_pool_resign",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 200,
        keyId: meta.keyId,
      });
      return json({ ok: true, meta }, 200);
    }

    const mpAbortMatch = path.match(/^\/internal\/pool\/foz\/([^/]+)\/([^/]+)\/multipart\/abort$/);
    if (mpAbortMatch && method === "DELETE") {
      const [, bucket, gameId] = mpAbortMatch;
      const uploadId = url.searchParams.get("uploadId")?.trim() ?? "";
      if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId) || !uploadId) {
        return json({ error: "invalid params" }, 400);
      }
      const upload = env.CACHE_BUCKET.resumeMultipartUpload(`pool/foz/${bucket}/${gameId}.foz`, uploadId);
      await upload.abort();
      return json({ aborted: true }, 200);
    }

    const putPoolMatch = path.match(/^\/internal\/pool\/foz\/([^/]+)\/([^/]+)$/);
    if (putPoolMatch && method === "PUT") {
      const [, bucket, gameId] = putPoolMatch;
      if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
        return json({ error: "invalid bucket or gameId" }, 400);
      }
      const declaredLenRaw = request.headers.get("Content-Length");
      const declaredLen = declaredLenRaw !== null ? Number(declaredLenRaw) : 0;
      const declaredShaRaw = request.headers.get("X-Content-Sha256")?.trim().toLowerCase() ?? "";
      const hasDeclaredSha = SHA256_RE.test(declaredShaRaw);
      const signing = parsePoolSigning({
        updatedAt: request.headers.get("X-Amphora-Updated-At"),
        signature: request.headers.get("X-Amphora-Signature"),
        keyId: request.headers.get("X-Amphora-Key-Id"),
      });
      if (!signing.ok) return json({ error: signing.error }, 400);
      const now = signing.value.updatedAt ?? new Date().toISOString();
      const exeName = sanitizeHeader(request.headers.get("X-Amphora-Exe"));
      const addedSubmissions = Math.max(1, Number(request.headers.get("X-Amphora-Submissions") ?? "1") || 1);

      let sha: string;
      let size: number;

      if (
        hasDeclaredSha &&
        declaredLen >= MIN_FOZ_BYTES &&
        declaredLen <= MAX_POOL_SINGLE_PUT_BYTES &&
        Number.isSafeInteger(declaredLen) &&
        request.body
      ) {
        if (signing.value.signature) {
          const verified = await verifyEd25519Signature(
            env,
            signing.value.keyId!,
            signing.value.signature,
            canonicalPoolMessage(bucket, gameId, declaredShaRaw, declaredLen, now),
          );
          if (!verified.ok) {
            logEvent(request, startedAt, {
              event: "internal_pool_publish",
              bucket,
              gameId: gameId.slice(0, 16),
              status: verified.status,
              reason: verified.error,
              keyId: signing.value.keyId,
            });
            return json({ error: verified.error }, verified.status);
          }
        }
        const checked = await readMagicPrefixAndBuildStream(request.body, declaredLen);
        if (!checked.ok) {
          return json({ error: "invalid pool archive" }, 400);
        }
        sha = declaredShaRaw;
        size = declaredLen;
        try {
          await env.CACHE_BUCKET.put(`pool/foz/${bucket}/${gameId}.foz`, checked.stream, {
            sha256: sha,
            httpMetadata: { contentType: "application/octet-stream" },
            customMetadata: {
              sha256: sha,
              updatedAt: now,
              ...(exeName ? { exeName } : {}),
            },
          });
        } catch {
          return json({ error: "pool checksum or length mismatch" }, 400);
        }
      } else {
        if (declaredLen > MAX_BUFFERED_BYTES) {
          return json({ error: "X-Content-Sha256 and Content-Length required for pools over 16 MiB" }, 400);
        }
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.byteLength < MIN_FOZ_BYTES || bytes.byteLength > MAX_POOL_BYTES || !hasFozMagic(bytes)) {
          return json({ error: "invalid pool archive" }, 400);
        }
        sha = await sha256Hex(bytes);
        size = bytes.byteLength;
        if (signing.value.signature) {
          const verified = await verifyEd25519Signature(
            env,
            signing.value.keyId!,
            signing.value.signature,
            canonicalPoolMessage(bucket, gameId, sha, size, now),
          );
          if (!verified.ok) {
            logEvent(request, startedAt, {
              event: "internal_pool_publish",
              bucket,
              gameId: gameId.slice(0, 16),
              status: verified.status,
              reason: verified.error,
              keyId: signing.value.keyId,
            });
            return json({ error: verified.error }, verified.status);
          }
        }
        await env.CACHE_BUCKET.put(`pool/foz/${bucket}/${gameId}.foz`, bytes, {
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata: {
            sha256: sha,
            updatedAt: now,
            ...(exeName ? { exeName } : {}),
          },
        });
      }

      const prevMeta = await readPoolMeta(env, bucket, gameId);
      const meta: PoolMeta = {
        gameId,
        bucket,
        sha256: sha,
        size,
        updatedAt: now,
        submissions: (prevMeta?.submissions ?? 0) + addedSubmissions,
        exeName: exeName ?? prevMeta?.exeName,
        signature: signing.value.signature,
        keyId: signing.value.keyId,
      };
      // Update meta.json and per-bucket index.json
      try {
        await writePoolMeta(env, meta);
      } catch (err) {
        if (err instanceof PoolIndexConflictError) {
          logEvent(request, startedAt, {
            event: "internal_pool_index_conflict",
            bucket,
            gameId: gameId.slice(0, 16),
            status: 409,
          });
          return json({ error: err.message }, 409);
        }
        throw err;
      }

      logEvent(request, startedAt, {
        event: "internal_pool_publish",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 200,
        bytes: size,
        submissions: meta.submissions,
        signed: Boolean(meta.signature),
        keyId: meta.keyId,
      });
      return json({ ok: true, meta }, 200);
    }

    const putRuntimeMatch = path.match(/^\/internal\/runtime\/p([1-9][0-9]{0,2})$/);
    if (putRuntimeMatch && method === "PUT") {
      const protocol = Number(putRuntimeMatch[1]);
      const signing = parsePoolSigning({
        updatedAt: request.headers.get("X-Amphora-Updated-At"),
        signature: request.headers.get("X-Amphora-Signature"),
        keyId: request.headers.get("X-Amphora-Key-Id"),
      });
      if (!signing.ok) return json({ error: signing.error }, 400);
      if (!signing.value.signature || !signing.value.keyId || !signing.value.updatedAt) {
        return json({ error: "X-Amphora-Signature, X-Amphora-Key-Id, and X-Amphora-Updated-At are required" }, 400);
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength < 2 || bytes.byteLength > 256 * 1024) {
        return json({ error: "invalid runtime manifest size" }, 400);
      }
      let parsed: {
        format?: unknown;
        protocol?: unknown;
        id?: unknown;
        runtime?: { name?: unknown; url?: unknown; sha256?: unknown };
        components?: unknown;
      };
      try {
        parsed = JSON.parse(new TextDecoder().decode(bytes)) as typeof parsed;
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      if (
        parsed.format !== 1 ||
        parsed.protocol !== protocol ||
        typeof parsed.id !== "string" ||
        !parsed.id.trim() ||
        !parsed.runtime ||
        typeof parsed.runtime.name !== "string" ||
        typeof parsed.runtime.url !== "string" ||
        !parsed.runtime.url.startsWith("https://") ||
        typeof parsed.runtime.sha256 !== "string" ||
        !SHA256_RE.test(parsed.runtime.sha256.toLowerCase()) ||
        !Array.isArray(parsed.components)
      ) {
        return json({ error: "invalid runtime channel manifest" }, 400);
      }
      const sha = await sha256Hex(bytes);
      const declaredSha = request.headers.get("X-Content-Sha256")?.trim().toLowerCase();
      if (declaredSha && declaredSha !== sha) {
        return json({ error: "X-Content-Sha256 mismatch" }, 400);
      }
      const verified = await verifyEd25519Signature(
        env,
        signing.value.keyId,
        signing.value.signature,
        canonicalRuntimeMessage(protocol, 1, sha, bytes.byteLength, signing.value.updatedAt),
      );
      if (!verified.ok) {
        logEvent(request, startedAt, {
          event: "internal_runtime_publish",
          protocol,
          id: parsed.id,
          status: verified.status,
          reason: verified.error,
          keyId: signing.value.keyId,
        });
        return json({ error: verified.error }, verified.status);
      }
      const meta = {
        format: 1,
        protocol,
        id: parsed.id,
        sha256: sha,
        size: bytes.byteLength,
        updatedAt: signing.value.updatedAt,
        signature: signing.value.signature,
        keyId: signing.value.keyId,
      };
      await env.CACHE_BUCKET.put(`runtime/p${protocol}.json`, bytes, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { sha256: sha, updatedAt: meta.updatedAt, id: parsed.id },
      });
      await env.CACHE_BUCKET.put(`runtime/p${protocol}.meta.json`, JSON.stringify(meta), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { sha256: sha, updatedAt: meta.updatedAt, id: parsed.id },
      });
      if (typeof caches !== "undefined" && "default" in caches) {
        await Promise.all([
          caches.default.delete(new Request(`${url.origin}/v1/runtime/p${protocol}.json`)),
          caches.default.delete(new Request(`${url.origin}/v1/runtime/p${protocol}.meta.json`)),
        ]);
      }
      logEvent(request, startedAt, {
        event: "internal_runtime_publish",
        protocol,
        id: parsed.id,
        status: 200,
        bytes: bytes.byteLength,
        keyId: meta.keyId,
      });
      return json({ ok: true, meta }, 200);
    }

    if (method === "PUT" && path === "/internal/fixes/v1") {
      const signing = parsePoolSigning({
        updatedAt: request.headers.get("X-Amphora-Updated-At"),
        signature: request.headers.get("X-Amphora-Signature"),
        keyId: request.headers.get("X-Amphora-Key-Id"),
      });
      if (!signing.ok) return json({ error: signing.error }, 400);
      if (!signing.value.signature || !signing.value.keyId || !signing.value.updatedAt) {
        return json({ error: "X-Amphora-Signature, X-Amphora-Key-Id, and X-Amphora-Updated-At are required" }, 400);
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength < 2 || bytes.byteLength > 1024 * 1024) {
        return json({ error: "invalid fixes bundle size" }, 400);
      }
      let parsed: { format?: unknown; fixes?: unknown };
      try {
        parsed = JSON.parse(new TextDecoder().decode(bytes)) as { format?: unknown; fixes?: unknown };
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      if (parsed.format !== 1 || !Array.isArray(parsed.fixes)) {
        return json({ error: "fixes bundle must have format=1 and fixes array" }, 400);
      }
      const sha = await sha256Hex(bytes);
      const declaredSha = request.headers.get("X-Content-Sha256")?.trim().toLowerCase();
      if (declaredSha && declaredSha !== sha) {
        return json({ error: "X-Content-Sha256 mismatch" }, 400);
      }
      const verified = await verifyEd25519Signature(
        env,
        signing.value.keyId,
        signing.value.signature,
        canonicalFixesMessage(1, sha, bytes.byteLength, signing.value.updatedAt),
      );
      if (!verified.ok) {
        logEvent(request, startedAt, {
          event: "internal_fixes_publish",
          status: verified.status,
          reason: verified.error,
          keyId: signing.value.keyId,
        });
        return json({ error: verified.error }, verified.status);
      }
      const meta = {
        format: 1,
        sha256: sha,
        size: bytes.byteLength,
        updatedAt: signing.value.updatedAt,
        signature: signing.value.signature,
        keyId: signing.value.keyId,
      };
      await env.CACHE_BUCKET.put("fixes/v1.json", bytes, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { sha256: sha, updatedAt: meta.updatedAt },
      });
      await env.CACHE_BUCKET.put("fixes/v1.meta.json", JSON.stringify(meta), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { sha256: sha, updatedAt: meta.updatedAt },
      });
      if (typeof caches !== "undefined" && "default" in caches) {
        await Promise.all([
          caches.default.delete(new Request(`${url.origin}/v1/fixes/v1.json`)),
          caches.default.delete(new Request(`${url.origin}/v1/fixes/v1.meta.json`)),
        ]);
      }
      logEvent(request, startedAt, {
        event: "internal_fixes_publish",
        status: 200,
        bytes: bytes.byteLength,
        fixes: parsed.fixes.length,
        keyId: meta.keyId,
      });
      return json({ ok: true, meta }, 200);
    }

    if (method === "DELETE" && path === "/internal/inbox") {
      const payload = (await request.json()) as { keys?: string[] };
      const keys = (payload.keys ?? []).filter((k) => typeof k === "string" && k.startsWith("inbox/"));
      if (keys.length === 0) return json({ deleted: 0 }, 200);
      await env.CACHE_BUCKET.delete(keys);
      return json({ deleted: keys.length }, 200);
    }

    return json({ error: "not found" }, 404);
  }

  return json({ error: "not found" }, 404);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};

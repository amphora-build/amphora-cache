export interface Env {
  CACHE_BUCKET: R2Bucket;
  MERGE_TOKEN?: string;
  CHALLENGE_SECRET?: string;
  REMOTE_DISABLED?: string;
  SUBMIT_DISABLED?: string;
}

export interface PoolMeta {
  gameId: string;
  bucket: string;
  sha256: string;
  size: number;
  updatedAt: string;
  submissions: number;
  exeName?: string;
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
    }
  >;
}

// Valve Fossilize archive magic: 0x81 "FOSSILIZEDB" (12 bytes) + 4-byte version.
const FOZ_MAGIC = new Uint8Array([
  0x81, 0x46, 0x4f, 0x53, 0x53, 0x49, 0x4c, 0x49, 0x5a, 0x45, 0x44, 0x42,
]);
const MIN_FOZ_BYTES = 64;
const MAX_SUBMIT_BYTES = 15 * 1024 * 1024; // 15 MiB per incremental upload
const MAX_POOL_BYTES = 40 * 1024 * 1024; // 40 MiB merged pool cap per game
const MAX_INBOX_PER_GAME = 10;
const MAX_GLOBAL_INBOX_FILES = 200;
const MAX_GLOBAL_INBOX_BYTES = 300 * 1024 * 1024; // 300 MiB inbox cap
const MAX_GLOBAL_BUCKET_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB hard cap (< 10 GiB free tier)
const RATE_LIMIT_PER_HOUR = 15;
const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const BASE_POW_DIFFICULTY = 20; // ~1M SHA-256 hashes (~0.4s on ARM64 phone, huge cost for bots)
const MAX_POW_DIFFICULTY = 24; // ~16M hashes under heavy load

const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;
const GAME_ID_RE = /^[0-9a-f]{16,64}$/;
const NONCE_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function hasFozMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < FOZ_MAGIC.length + 4) return false;
  for (let i = 0; i < FOZ_MAGIC.length; i++) {
    if (bytes[i] !== FOZ_MAGIC[i]) return false;
  }
  return true;
}

export async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await sha256Bytes(bytes);
  return Array.from(digest)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function countLeadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
    } else {
      bits += Math.clz32(byte) - 24;
      break;
    }
  }
  return bits;
}

async function hmacSign(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  return Array.from(sig)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function issueChallenge(
  secret: string,
  ip: string,
  difficulty: number,
  nowMs = Date.now(),
): Promise<{ challenge: string; difficulty: number; expiresAt: number }> {
  const expiresAt = nowMs + CHALLENGE_TTL_MS;
  const saltBytes = new Uint8Array(12);
  crypto.getRandomValues(saltBytes);
  const salt = Array.from(saltBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const ipHash = (await sha256Hex(new TextEncoder().encode(`${secret}:${ip}`))).slice(0, 16);
  const payload = `${expiresAt}.${difficulty}.${ipHash}.${salt}`;
  const sig = (await hmacSign(secret, payload)).slice(0, 32);
  return { challenge: `${payload}.${sig}`, difficulty, expiresAt };
}

export async function verifyPow(
  secret: string,
  ip: string,
  challenge: string,
  nonce: string,
  payloadSha256: string,
  nowMs = Date.now(),
): Promise<{ ok: true; difficulty: number } | { ok: false; reason: string }> {
  if (!NONCE_RE.test(nonce)) return { ok: false, reason: "invalid_nonce" };
  const parts = challenge.split(".");
  if (parts.length !== 5) return { ok: false, reason: "malformed_challenge" };
  const [expStr, diffStr, ipHash, salt, sig] = parts;
  const expiresAt = Number(expStr);
  const difficulty = Number(diffStr);
  if (!Number.isFinite(expiresAt) || expiresAt < nowMs) return { ok: false, reason: "challenge_expired" };
  if (expiresAt > nowMs + CHALLENGE_TTL_MS + 60_000) return { ok: false, reason: "challenge_future" };
  if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > MAX_POW_DIFFICULTY) {
    return { ok: false, reason: "invalid_difficulty" };
  }
  const expectedIpHash = (await sha256Hex(new TextEncoder().encode(`${secret}:${ip}`))).slice(0, 16);
  if (!timingSafeEqual(ipHash, expectedIpHash)) return { ok: false, reason: "ip_mismatch" };
  const expectedSig = (await hmacSign(secret, `${expStr}.${diffStr}.${ipHash}.${salt}`)).slice(0, 32);
  if (!timingSafeEqual(sig, expectedSig)) return { ok: false, reason: "bad_signature" };

  const proof = await sha256Bytes(new TextEncoder().encode(`${challenge}:${payloadSha256}:${nonce}`));
  if (countLeadingZeroBits(proof) < difficulty) return { ok: false, reason: "insufficient_pow" };
  return { ok: true, difficulty };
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

function isFlagEnabled(val: string | undefined): boolean {
  return val?.trim().toLowerCase() === "true" || val?.trim() === "1";
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "local";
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
  const ip = clientIp(request);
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

async function markChallengeUsed(challenge: string): Promise<boolean> {
  if (typeof caches === "undefined" || !("default" in caches)) return true;
  const cacheKey = new Request(`https://pow-used.internal/${encodeURIComponent(challenge)}`);
  const cache = caches.default;
  if (await cache.match(cacheKey)) return false;
  await cache.put(cacheKey, new Response("1", { headers: { "Cache-Control": "public, max-age=360" } }));
  return true;
}

async function measureBucketUsage(
  bucket: R2Bucket,
  prefix: string,
  limit = 1000,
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

function adaptiveDifficulty(inboxCount: number): number {
  if (inboxCount >= 100) return MAX_POW_DIFFICULTY; // 24 bits (~16M hashes)
  if (inboxCount >= 40) return 22; // ~4M hashes
  return BASE_POW_DIFFICULTY; // 20 bits (~1M hashes)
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
      powRequired: Boolean(env.CHALLENGE_SECRET?.trim()),
      remoteDisabled: isFlagEnabled(env.REMOTE_DISABLED),
      submitDisabled: isFlagEnabled(env.SUBMIT_DISABLED),
      endpoints: {
        index: "/v1/foz/:bucket/index.json",
        meta: "/v1/foz/:bucket/:gameId.meta.json",
        download: "/v1/foz/:bucket/:gameId.foz",
        challenge: "GET /v1/foz/challenge",
        submit: "POST /v1/foz/:bucket/:gameId/submit",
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

  // Public GET /v1/foz/challenge (stateless HMAC-signed adaptive PoW challenge)
  if (method === "GET" && path === "/v1/foz/challenge") {
    if (isFlagEnabled(env.SUBMIT_DISABLED)) {
      logEvent(request, startedAt, { event: "challenge", status: 503, reason: "submit_disabled" });
      return json({ error: "submissions paused" }, 503, { "Cache-Control": "no-store" });
    }
    const secret = env.CHALLENGE_SECRET?.trim();
    if (!secret) {
      logEvent(request, startedAt, { event: "challenge", status: 503, reason: "no_challenge_secret" });
      return json({ error: "challenge not configured" }, 503, { "Cache-Control": "no-store" });
    }
    const inboxUsage = await measureBucketUsage(env.CACHE_BUCKET, "inbox/foz/", MAX_GLOBAL_INBOX_FILES + 1);
    if (inboxUsage.count >= MAX_GLOBAL_INBOX_FILES || inboxUsage.bytes >= MAX_GLOBAL_INBOX_BYTES) {
      logEvent(request, startedAt, { event: "challenge", status: 503, reason: "global_inbox_full", ...inboxUsage });
      return json({ error: "inbox temporarily full" }, 503, { "Cache-Control": "no-store" });
    }
    const diff = adaptiveDifficulty(inboxUsage.count);
    const issued = await issueChallenge(secret, clientIp(request), diff);
    logEvent(request, startedAt, { event: "challenge", status: 200, difficulty: diff, inboxCount: inboxUsage.count });
    return json(issued, 200, { "Cache-Control": "no-store" });
  }

  // Edge Cache lookup for public GET /v1/foz/* (index, meta, .foz)
  const isCacheableGet = method === "GET" && path.startsWith("/v1/foz/") && path !== "/v1/foz/challenge";
  const edgeCache = isCacheableGet && typeof caches !== "undefined" && "default" in caches ? caches.default : null;
  if (edgeCache && !request.headers.get("If-None-Match")) {
    const cached = await edgeCache.match(request);
    if (cached) {
      logEvent(request, startedAt, { event: "edge_cache_hit", status: cached.status });
      return cached;
    }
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

    const declaredLen = Number(request.headers.get("Content-Length") ?? "0");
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

    // Require signed PoW headers before reading large bodies when CHALLENGE_SECRET is configured.
    const challengeSecret = env.CHALLENGE_SECRET?.trim();
    const challengeHdr = request.headers.get("X-Amphora-Challenge")?.trim() ?? "";
    const nonceHdr = request.headers.get("X-Amphora-Nonce")?.trim() ?? "";
    if (challengeSecret && (!challengeHdr || !nonceHdr)) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 403,
        reason: "missing_pow",
      });
      return json({ error: "proof-of-work required", challengeUrl: "/v1/foz/challenge" }, 403);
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
    if (bytes.byteLength > MAX_SUBMIT_BYTES) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 413,
        bytes: bytes.byteLength,
        reason: "too_large",
      });
      return json({ error: "payload too large", maxBytes: MAX_SUBMIT_BYTES }, 413);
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

    if (challengeSecret) {
      const pow = await verifyPow(challengeSecret, clientIp(request), challengeHdr, nonceHdr, sha);
      if (!pow.ok) {
        logEvent(request, startedAt, {
          event: "submit",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 403,
          reason: pow.reason,
        });
        return json({ error: "invalid proof-of-work", reason: pow.reason }, 403);
      }
      const fresh = await markChallengeUsed(challengeHdr);
      if (!fresh) {
        logEvent(request, startedAt, {
          event: "submit",
          bucket,
          gameId: gameId.slice(0, 16),
          status: 403,
          reason: "challenge_replayed",
        });
        return json({ error: "challenge already used" }, 403);
      }
    }

    const exeName = sanitizeHeader(request.headers.get("X-Amphora-Exe"));
    const gpu = sanitizeHeader(request.headers.get("X-Amphora-Gpu"));
    const runtime = sanitizeHeader(request.headers.get("X-Amphora-Runtime"));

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
          gpu,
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
        gpu,
      });
      return json({ status: "duplicate", sha256: sha, size: bytes.byteLength }, 200);
    }

    // Enforce per-game inbox cap, global inbox cap, and global 8 GiB free-tier safety ceiling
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

    const globalInbox = await measureBucketUsage(env.CACHE_BUCKET, "inbox/foz/", MAX_GLOBAL_INBOX_FILES + 1);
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

    const poolUsage = await measureBucketUsage(env.CACHE_BUCKET, "pool/foz/", 5000);
    if (poolUsage.bytes + globalInbox.bytes + bytes.byteLength > MAX_GLOBAL_BUCKET_BYTES) {
      logEvent(request, startedAt, {
        event: "submit",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 503,
        reason: "bucket_cap_reached",
        totalBytes: poolUsage.bytes + globalInbox.bytes,
      });
      return json({ error: "storage cap reached" }, 503, { "Cache-Control": "no-store" });
    }

    const customMetadata: Record<string, string> = {
      sha256: sha,
      size: String(bytes.byteLength),
      submittedAt: new Date().toISOString(),
    };
    if (exeName) customMetadata.exeName = exeName;
    if (gpu) customMetadata.gpu = gpu;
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
      gpu,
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
      const poolPage = await env.CACHE_BUCKET.list({ prefix: "pool/foz/", limit: 1000 });
      const inboxPage = await env.CACHE_BUCKET.list({ prefix: "inbox/foz/", limit: 1000 });
      const poolFoz = poolPage.objects.filter((o) => o.key.endsWith(".foz"));
      const stats = {
        poolGames: poolFoz.length,
        poolBytes: poolFoz.reduce((acc, o) => acc + o.size, 0),
        pendingInbox: inboxPage.objects.length,
        pendingInboxBytes: inboxPage.objects.reduce((acc, o) => acc + o.size, 0),
        powRequired: Boolean(env.CHALLENGE_SECRET?.trim()),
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

    const putPoolMatch = path.match(/^\/internal\/pool\/foz\/([^/]+)\/([^/]+)$/);
    if (putPoolMatch && method === "PUT") {
      const [, bucket, gameId] = putPoolMatch;
      if (!BUCKET_RE.test(bucket) || !GAME_ID_RE.test(gameId)) {
        return json({ error: "invalid bucket or gameId" }, 400);
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength < MIN_FOZ_BYTES || bytes.byteLength > MAX_POOL_BYTES || !hasFozMagic(bytes)) {
        return json({ error: "invalid pool archive" }, 400);
      }

      const sha = await sha256Hex(bytes);
      const now = new Date().toISOString();
      const exeName = sanitizeHeader(request.headers.get("X-Amphora-Exe"));
      const addedSubmissions = Math.max(1, Number(request.headers.get("X-Amphora-Submissions") ?? "1") || 1);

      const prevMetaObj = await env.CACHE_BUCKET.get(`pool/foz/${bucket}/${gameId}.meta.json`);
      const prevMeta = prevMetaObj ? ((await prevMetaObj.json()) as Partial<PoolMeta>) : undefined;
      const meta: PoolMeta = {
        gameId,
        bucket,
        sha256: sha,
        size: bytes.byteLength,
        updatedAt: now,
        submissions: (prevMeta?.submissions ?? 0) + addedSubmissions,
        exeName: exeName ?? prevMeta?.exeName,
      };

      await env.CACHE_BUCKET.put(`pool/foz/${bucket}/${gameId}.foz`, bytes, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: {
          sha256: sha,
          updatedAt: now,
          ...(meta.exeName ? { exeName: meta.exeName } : {}),
        },
      });
      await env.CACHE_BUCKET.put(`pool/foz/${bucket}/${gameId}.meta.json`, JSON.stringify(meta, null, 2), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });

      // Update per-bucket index.json
      const indexKey = `pool/foz/${bucket}/index.json`;
      const prevIndexObj = await env.CACHE_BUCKET.get(indexKey);
      const index: BucketIndex = prevIndexObj
        ? ((await prevIndexObj.json()) as BucketIndex)
        : { format: 1, bucket, updatedAt: now, games: {} };
      index.updatedAt = now;
      index.games[gameId] = {
        sha256: sha,
        size: bytes.byteLength,
        updatedAt: now,
        ...(meta.exeName ? { exeName: meta.exeName } : {}),
      };
      await env.CACHE_BUCKET.put(indexKey, JSON.stringify(index, null, 2), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });

      logEvent(request, startedAt, {
        event: "internal_pool_publish",
        bucket,
        gameId: gameId.slice(0, 16),
        status: 200,
        bytes: bytes.byteLength,
        submissions: meta.submissions,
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

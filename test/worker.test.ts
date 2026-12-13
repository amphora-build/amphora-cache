import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  canonicalFixesMessage,
  canonicalPoolMessage,
  canonicalRuntimeMessage,
  handleRequest,
  hasFozMagic,
  PoolIndexConflictError,
  sha256Hex,
  verifyEd25519Signature,
  writePoolMeta,
  type Env,
  type PoolMeta,
} from "../src/index.ts";

class MemoryR2 {
  version = 0;
  store = new Map<
    string,
    { bytes: Uint8Array; customMetadata?: Record<string, string>; httpMetadata?: Record<string, string>; etag: string }
  >();

  async get(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    const bytes = entry.bytes;
    return {
      key,
      size: bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      customMetadata: entry.customMetadata,
      httpMetadata: entry.httpMetadata,
      body: new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      async text() {
        return new TextDecoder().decode(bytes);
      },
      async json() {
        return JSON.parse(new TextDecoder().decode(bytes));
      },
    };
  }

  async head(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      customMetadata: entry.customMetadata,
    };
  }

  async put(
    key: string,
    value: Uint8Array | string | ArrayBuffer | ReadableStream<Uint8Array>,
    opts?: {
      sha256?: string;
      customMetadata?: Record<string, string>;
      httpMetadata?: Record<string, string>;
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
    },
  ) {
    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof Uint8Array) {
      bytes = value;
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        if (chunk) {
          chunks.push(chunk);
          total += chunk.byteLength;
        }
      }
      bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
    }
    const sha = await sha256Hex(bytes);
    if (opts?.sha256 && opts.sha256.toLowerCase() !== sha) {
      throw new Error(`sha256 mismatch: expected ${opts.sha256}, got ${sha}`);
    }
    if (opts?.onlyIf) {
      const existing = this.store.get(key);
      if (opts.onlyIf.etagMatches !== undefined) {
        if (!existing || existing.etag !== opts.onlyIf.etagMatches) {
          return null;
        }
      }
      if (opts.onlyIf.etagDoesNotMatch !== undefined) {
        if (opts.onlyIf.etagDoesNotMatch === "*") {
          if (existing) return null;
        } else if (existing && existing.etag === opts.onlyIf.etagDoesNotMatch) {
          return null;
        }
      }
    }
    const etag = `${sha.slice(0, 16)}-${++this.version}`;
    this.store.set(key, {
      bytes,
      customMetadata: opts?.customMetadata,
      httpMetadata: opts?.httpMetadata,
      etag,
    });
    return { key, size: bytes.byteLength, etag, httpEtag: `"${etag}"` };
  }

  async list(opts?: { prefix?: string; limit?: number }) {
    const prefix = opts?.prefix ?? "";
    const limit = opts?.limit ?? 1000;
    const objects = [...this.store.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .slice(0, limit)
      .map(([key, v]) => ({
        key,
        size: v.bytes.byteLength,
        customMetadata: v.customMetadata,
      }));
    return { objects, truncated: false };
  }

  uploads = new Map<
    string,
    {
      key: string;
      customMetadata?: Record<string, string>;
      httpMetadata?: Record<string, string>;
      parts: Map<number, { bytes: Uint8Array; etag: string }>;
    }
  >();

  private async toBytes(value: Uint8Array | string | ArrayBuffer | ReadableStream<Uint8Array>): Promise<Uint8Array> {
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    const reader = value.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (chunk) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }

  async createMultipartUpload(
    key: string,
    opts?: { customMetadata?: Record<string, string>; httpMetadata?: Record<string, string> },
  ) {
    const uploadId = `mp-${this.uploads.size + 1}`;
    this.uploads.set(uploadId, {
      key,
      customMetadata: opts?.customMetadata,
      httpMetadata: opts?.httpMetadata,
      parts: new Map(),
    });
    return this.resumeMultipartUpload(key, uploadId);
  }

  resumeMultipartUpload(key: string, uploadId: string) {
    const self = this;
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, value: Uint8Array | string | ArrayBuffer | ReadableStream<Uint8Array>) {
        const up = self.uploads.get(uploadId);
        if (!up || up.key !== key) throw new Error("unknown multipart upload");
        const bytes = await self.toBytes(value);
        const etag = `"p${partNumber}-${(await sha256Hex(bytes)).slice(0, 12)}"`;
        up.parts.set(partNumber, { bytes, etag });
        return { partNumber, etag };
      },
      async complete(parts: Array<{ partNumber: number; etag: string }>) {
        const up = self.uploads.get(uploadId);
        if (!up || up.key !== key) throw new Error("unknown multipart upload");
        const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
        const bufs: Uint8Array[] = [];
        let total = 0;
        for (const p of ordered) {
          const saved = up.parts.get(p.partNumber);
          if (!saved || saved.etag !== p.etag) throw new Error("missing or mismatched part");
          bufs.push(saved.bytes);
          total += saved.bytes.byteLength;
        }
        const merged = new Uint8Array(total);
        let off = 0;
        for (const b of bufs) {
          merged.set(b, off);
          off += b.byteLength;
        }
        const sha = await sha256Hex(merged);
        const etag = `${sha.slice(0, 16)}-${++self.version}`;
        self.store.set(key, {
          bytes: merged,
          customMetadata: up.customMetadata,
          httpMetadata: up.httpMetadata,
          etag,
        });
        self.uploads.delete(uploadId);
        return { key, size: merged.byteLength, etag, httpEtag: `"${etag}"` };
      },
      async abort() {
        self.uploads.delete(uploadId);
      },
    };
  }

  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      this.store.delete(k);
    }
  }
}

function makeFakeFoz(seed = 1, size = 128): Uint8Array {
  const buf = new Uint8Array(size);
  const magic = [0x81, 0x46, 0x4f, 0x53, 0x53, 0x49, 0x4c, 0x49, 0x5a, 0x45, 0x44, 0x42, 0x00, 0x00, 0x00, 0x06];
  buf.set(magic, 0);
  for (let i = 16; i < size; i++) buf[i] = (i + seed) & 0xff;
  return buf;
}

const GAME_ID = "20b0a083a72444ac3d5b55216b21ac83ea4e3837860b87d988859dc4a3d224aa";
const BUCKET = "dxvk3-vkd3d3";
const KEY_ID = "amphora-cache-2026-12";
// RFC 8032 section 7.1 TEST 2 keypair (matches scripts/test_signing.py).
const TEST_PRIV_PKCS8_B64 = "MC4CAQAwBQYDK2VwBCIEIEzNCJso/5banbbDRuwRTg9bijGfNaumJNqM9u1PuKb7";
const TEST_PUB_SPKI_B64 = "MCowBQYDK2VwAyEAPUAXw+hDiVqStwqnTRt+vJyYLM8uxJaMwM1V8Sr0Zgw=";

function b64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const testSigningKeyPromise = crypto.subtle.importKey(
  "pkcs8",
  b64ToUint8(TEST_PRIV_PKCS8_B64),
  { name: "Ed25519" },
  false,
  ["sign"],
);

async function signMessageHex(message: Uint8Array, privKey?: CryptoKey): Promise<string> {
  const key = privKey ?? (await testSigningKeyPromise);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, message));
  return Array.from(sig)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function makeEnv(r2 = new MemoryR2(), extra?: Partial<Env>): Env {
  return {
    CACHE_BUCKET: r2 as unknown as R2Bucket,
    MERGE_TOKEN: "test-merge-secret",
    SIGNING_PUBLIC_KEYS: JSON.stringify({ [KEY_ID]: TEST_PUB_SPKI_B64 }),
    ...extra,
  };
}

test("hasFozMagic validates Fossilize header", () => {
  assert.equal(hasFozMagic(makeFakeFoz()), true);
  assert.equal(hasFozMagic(new Uint8Array(128)), false);
  assert.equal(hasFozMagic(new Uint8Array(8)), false);
});

test("submit validates magic, size, dedupe, and writes inbox", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);

  // Reject invalid magic
  const bad = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      body: new Uint8Array(128),
    }),
    env,
  );
  assert.equal(bad.status, 400);

  // Accept valid foz
  const foz = makeFakeFoz(7, 256);
  const ok = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      headers: { "X-Amphora-Exe": "Heaven.exe", "X-Amphora-Gpu": "Adreno 830" },
      body: foz,
    }),
    env,
  );
  assert.equal(ok.status, 202);
  const body = (await ok.json()) as { status: string; sha256: string; size: number };
  assert.equal(body.status, "accepted");
  assert.equal(body.size, 256);

  // Duplicate upload returns 200 duplicate
  const dup = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      body: foz,
    }),
    env,
  );
  assert.equal(dup.status, 200);
  assert.equal(((await dup.json()) as { status: string }).status, "duplicate");

  // Streaming submit with X-Content-Sha256 + Content-Length: valid, duplicate, bad magic, bad checksum, too large
  const streamFoz = makeFakeFoz(99, 512);
  const streamSha = await sha256Hex(streamFoz);
  const streamOk = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      headers: {
        "Content-Length": String(streamFoz.byteLength),
        "X-Content-Sha256": streamSha,
        "X-Amphora-Exe": "StreetFighter6.exe",
      },
      body: streamFoz,
    }),
    env,
  );
  assert.equal(streamOk.status, 202);

  // Streaming duplicate short-circuits before reading body
  const streamDup = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      headers: {
        "Content-Length": String(streamFoz.byteLength),
        "X-Content-Sha256": streamSha,
      },
      body: streamFoz,
    }),
    env,
  );
  assert.equal(streamDup.status, 200);

  // Streaming bad checksum rejected with 400 and never persisted
  const wrongSha = "0".repeat(64);
  const streamBadSha = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      headers: {
        "Content-Length": String(streamFoz.byteLength),
        "X-Content-Sha256": wrongSha,
      },
      body: streamFoz,
    }),
    env,
  );
  assert.equal(streamBadSha.status, 400);
  assert.equal(await r2.head(`inbox/foz/${BUCKET}/${GAME_ID}/${wrongSha}.foz`), null);

  // Streaming payload > 95 MiB rejected with 413
  const tooBig = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      headers: {
        "Content-Length": String(96 * 1024 * 1024),
        "X-Content-Sha256": "1".repeat(64),
      },
      body: streamFoz,
    }),
    env,
  );
  assert.equal(tooBig.status, 413);
});

test("internal multipart pool publish supports multi-chunk R2 uploads up to 256 MiB", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);
  const full = makeFakeFoz(77, 1024);
  const sha = await sha256Hex(full);
  const part1 = full.subarray(0, 512);
  const part2 = full.subarray(512);
  const auth = { Authorization: "Bearer test-merge-secret" };

  const startRes = await handleRequest(
    new Request(`https://cache.test/internal/pool/foz/${BUCKET}/${GAME_ID}/multipart/start`, {
      method: "POST",
      headers: { ...auth, "X-Content-Sha256": sha, "X-Amphora-Exe": "StreetFighter6.exe" },
    }),
    env,
  );
  assert.equal(startRes.status, 200);
  const { uploadId } = (await startRes.json()) as { uploadId: string };

  const p1Res = await handleRequest(
    new Request(
      `https://cache.test/internal/pool/foz/${BUCKET}/${GAME_ID}/multipart/part?uploadId=${uploadId}&partNumber=1`,
      {
        method: "PUT",
        headers: { ...auth, "Content-Length": String(part1.byteLength) },
        body: part1,
      },
    ),
    env,
  );
  assert.equal(p1Res.status, 200);
  const p1 = (await p1Res.json()) as { partNumber: number; etag: string };

  const p2Res = await handleRequest(
    new Request(
      `https://cache.test/internal/pool/foz/${BUCKET}/${GAME_ID}/multipart/part?uploadId=${uploadId}&partNumber=2`,
      {
        method: "PUT",
        headers: { ...auth, "Content-Length": String(part2.byteLength) },
        body: part2,
      },
    ),
    env,
  );
  assert.equal(p2Res.status, 200);
  const p2 = (await p2Res.json()) as { partNumber: number; etag: string };

  const compRes = await handleRequest(
    new Request(`https://cache.test/internal/pool/foz/${BUCKET}/${GAME_ID}/multipart/complete`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        uploadId,
        parts: [p1, p2],
        sha256: sha,
        size: full.byteLength,
        exeName: "StreetFighter6.exe",
        submissions: 2,
      }),
    }),
    env,
  );
  assert.equal(compRes.status, 200);

  const dlRes = await handleRequest(new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}.foz`), env);
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get("X-Content-Sha256"), sha);
  assert.deepEqual(new Uint8Array(await dlRes.arrayBuffer()), full);
});

test("internal merger auth, pool publish, index, download, and 304 ETag", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);
  const foz = makeFakeFoz(42, 512);

  // Unauthorized internal request rejected
  const unauth = await handleRequest(new Request("https://cache.test/internal/inbox"), env);
  assert.equal(unauth.status, 401);

  // Submit to inbox
  await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      headers: { "X-Amphora-Exe": "Heaven.exe" },
      body: foz,
    }),
    env,
  );

  // List inbox
  const inboxRes = await handleRequest(
    new Request("https://cache.test/internal/inbox", {
      headers: { Authorization: "Bearer test-merge-secret" },
    }),
    env,
  );
  assert.equal(inboxRes.status, 200);
  const inbox = (await inboxRes.json()) as { count: number; objects: Array<{ key: string }> };
  assert.equal(inbox.count, 1);

  // Publish merged pool
  const pubRes = await handleRequest(
    new Request(`https://cache.test/internal/pool/foz/${BUCKET}/${GAME_ID}`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer test-merge-secret",
        "X-Amphora-Exe": "Heaven.exe",
        "X-Amphora-Submissions": "1",
      },
      body: foz,
    }),
    env,
  );
  assert.equal(pubRes.status, 200);

  // Delete merged inbox key
  const delRes = await handleRequest(
    new Request("https://cache.test/internal/inbox", {
      method: "DELETE",
      headers: { Authorization: "Bearer test-merge-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [inbox.objects[0].key] }),
    }),
    env,
  );
  assert.equal(delRes.status, 200);
  assert.equal(((await delRes.json()) as { deleted: number }).deleted, 1);

  // Public meta + index + foz download + 304 ETag
  const metaRes = await handleRequest(new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}.meta.json`), env);
  assert.equal(metaRes.status, 200);
  const meta = (await metaRes.json()) as { sha256: string; size: number; exeName: string };
  assert.equal(meta.size, 512);
  assert.equal(meta.exeName, "Heaven.exe");

  const idxRes = await handleRequest(new Request(`https://cache.test/v1/foz/${BUCKET}/index.json`), env);
  assert.equal(idxRes.status, 200);
  const idx = (await idxRes.json()) as { games: Record<string, { sha256: string }> };
  assert.equal(idx.games[GAME_ID].sha256, meta.sha256);

  const dlRes = await handleRequest(new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}.foz`), env);
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get("X-Content-Sha256"), meta.sha256);
  const etag = dlRes.headers.get("ETag")!;
  assert.equal((await dlRes.arrayBuffer()).byteLength, 512);

  const notMod = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}.foz`, {
      headers: { "If-None-Match": etag },
    }),
    env,
  );
  assert.equal(notMod.status, 304);

  // /internal/stats reports pool bytes and pending inbox count
  const statsRes = await handleRequest(
    new Request("https://cache.test/internal/stats", {
      headers: { Authorization: "Bearer test-merge-secret" },
    }),
    env,
  );
  assert.equal(statsRes.status, 200);
  const stats = (await statsRes.json()) as { poolObjects: number; poolBytes: number; pendingInbox: number };
  assert.ok(stats.poolObjects >= 1);
  assert.ok(stats.poolBytes >= 512);
  assert.equal(stats.pendingInbox, 0);
});

test("REMOTE_DISABLED and SUBMIT_DISABLED server kill switches", async () => {
  const r2 = new MemoryR2();
  const foz = makeFakeFoz(3, 128);

  const disabledEnv = { ...makeEnv(r2), REMOTE_DISABLED: "true" };
  const r1 = await handleRequest(new Request(`https://cache.test/v1/foz/${BUCKET}/index.json`), disabledEnv);
  assert.equal(r1.status, 503);
  const r2Res = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, { method: "POST", body: foz }),
    disabledEnv,
  );
  assert.equal(r2Res.status, 503);

  const submitOffEnv = { ...makeEnv(r2), SUBMIT_DISABLED: "true" };
  const idx = await handleRequest(new Request(`https://cache.test/v1/foz/${BUCKET}/index.json`), submitOffEnv);
  assert.equal(idx.status, 200);
  const sub = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, { method: "POST", body: foz }),
    submitOffEnv,
  );
  assert.equal(sub.status, 503);
});

const AUTH = { Authorization: "Bearer test-merge-secret" };
const DUMMY_SIGNATURE = "ab".repeat(64);
const SIGNED_AT = "2026-12-05T06:13:00.123Z";

async function readJson<T>(r2: MemoryR2, key: string): Promise<T> {
  const obj = await r2.get(key);
  assert.ok(obj, `${key} missing`);
  return (await obj.json()) as T;
}

type StoredMeta = { sha256: string; size: number; updatedAt: string; submissions: number; signature?: string; keyId?: string };
type StoredIndex = { games: Record<string, { sha256: string; size: number; updatedAt: string; signature?: string; keyId?: string }> };

function putPool(env: Env, foz: Uint8Array, headers: Record<string, string>) {
  return handleRequest(
    new Request(`https://cache.test/internal/pool/foz/${BUCKET}/${GAME_ID}`, {
      method: "PUT",
      headers: { ...AUTH, "X-Amphora-Submissions": "1", ...headers },
      body: foz,
    }),
    env,
  );
}

test("single PUT publish persists signature, keyId, and exact merger updatedAt", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);
  const foz = makeFakeFoz(11, 512);
  const sha = await sha256Hex(foz);
  const signature = await signMessageHex(canonicalPoolMessage(BUCKET, GAME_ID, sha, foz.byteLength, SIGNED_AT));

  const res = await putPool(env, foz, {
    "Content-Length": String(foz.byteLength),
    "X-Content-Sha256": sha,
    "X-Amphora-Updated-At": SIGNED_AT,
    "X-Amphora-Signature": signature.toUpperCase(),
    "X-Amphora-Key-Id": KEY_ID,
  });
  assert.equal(res.status, 200);

  const meta = await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`);
  assert.deepEqual(
    { sha256: meta.sha256, size: meta.size, updatedAt: meta.updatedAt, signature: meta.signature, keyId: meta.keyId },
    { sha256: sha, size: 512, updatedAt: SIGNED_AT, signature, keyId: KEY_ID },
  );
  const entry = (await readJson<StoredIndex>(r2, `pool/foz/${BUCKET}/index.json`)).games[GAME_ID];
  assert.deepEqual(entry, { sha256: sha, size: 512, updatedAt: SIGNED_AT, signature, keyId: KEY_ID });

  // Public endpoints expose the signed metadata
  const pubMeta = await handleRequest(new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}.meta.json`), env);
  assert.equal(((await pubMeta.json()) as StoredMeta).signature, signature);

  // Malformed signing input is rejected before anything is written
  for (const bad of [
    { "X-Amphora-Updated-At": SIGNED_AT, "X-Amphora-Signature": "ab".repeat(63), "X-Amphora-Key-Id": KEY_ID },
    { "X-Amphora-Updated-At": SIGNED_AT, "X-Amphora-Signature": DUMMY_SIGNATURE },
    { "X-Amphora-Signature": DUMMY_SIGNATURE, "X-Amphora-Key-Id": KEY_ID },
    { "X-Amphora-Updated-At": "yesterday" },
  ]) {
    const rej = await putPool(env, makeFakeFoz(12, 512), bad);
    assert.equal(rej.status, 400, JSON.stringify(bad));
  }
  assert.equal((await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`)).sha256, sha);

  // A later unsigned publish must not inherit the stale signature
  const unsigned = await putPool(env, makeFakeFoz(13, 256), {});
  assert.equal(unsigned.status, 200);
  const meta2 = await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`);
  assert.equal(meta2.signature, undefined);
  assert.equal(meta2.keyId, undefined);
  assert.notEqual(meta2.updatedAt, SIGNED_AT);
  const entry2 = (await readJson<StoredIndex>(r2, `pool/foz/${BUCKET}/index.json`)).games[GAME_ID];
  assert.equal(entry2.signature, undefined);
  assert.equal(entry2.updatedAt, meta2.updatedAt);
});

test("multipart publish persists signature, keyId, and exact merger updatedAt", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);
  const full = makeFakeFoz(21, 1024);
  const sha = await sha256Hex(full);
  const signature = await signMessageHex(canonicalPoolMessage(BUCKET, GAME_ID, sha, full.byteLength, SIGNED_AT));
  const base = `https://cache.test/internal/pool/foz/${BUCKET}/${GAME_ID}/multipart`;

  const startRes = await handleRequest(
    new Request(`${base}/start`, {
      method: "POST",
      headers: { ...AUTH, "X-Content-Sha256": sha, "X-Amphora-Updated-At": SIGNED_AT },
    }),
    env,
  );
  assert.equal(startRes.status, 200);
  const { uploadId } = (await startRes.json()) as { uploadId: string };
  assert.equal(r2.uploads.get(uploadId)?.customMetadata?.updatedAt, SIGNED_AT);

  const parts = [];
  for (const [i, chunk] of [full.subarray(0, 512), full.subarray(512)].entries()) {
    const res = await handleRequest(
      new Request(`${base}/part?uploadId=${uploadId}&partNumber=${i + 1}`, {
        method: "PUT",
        headers: { ...AUTH, "Content-Length": String(chunk.byteLength) },
        body: chunk,
      }),
      env,
    );
    assert.equal(res.status, 200);
    parts.push(await res.json());
  }

  const complete = (extra: Record<string, unknown>) =>
    handleRequest(
      new Request(`${base}/complete`, {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId, parts, sha256: sha, size: full.byteLength, submissions: 2, ...extra }),
      }),
      env,
    );
  const badRes = await complete({ updatedAt: SIGNED_AT, signature: "zz".repeat(64), keyId: KEY_ID });
  assert.equal(badRes.status, 400);
  assert.ok(r2.uploads.has(uploadId), "malformed signature must be rejected before completing the upload");

  const tamperedRes = await complete({ updatedAt: SIGNED_AT, signature: DUMMY_SIGNATURE, keyId: KEY_ID });
  assert.equal(tamperedRes.status, 403);
  assert.ok(r2.uploads.has(uploadId), "invalid ed25519 signature must be rejected before completing the upload");

  const compRes = await complete({ updatedAt: SIGNED_AT, signature, keyId: KEY_ID });
  assert.equal(compRes.status, 200);

  const meta = await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`);
  assert.equal(meta.updatedAt, SIGNED_AT);
  assert.equal(meta.signature, signature);
  assert.equal(meta.keyId, KEY_ID);
  assert.equal(meta.submissions, 2);
  const entry = (await readJson<StoredIndex>(r2, `pool/foz/${BUCKET}/index.json`)).games[GAME_ID];
  assert.deepEqual(entry, { sha256: sha, size: 1024, updatedAt: SIGNED_AT, signature, keyId: KEY_ID });
});

test("resign endpoint signs an existing pool in place and rejects mismatches", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);
  const foz = makeFakeFoz(31, 512);
  const sha = await sha256Hex(foz);
  assert.equal((await putPool(env, foz, { "X-Amphora-Exe": "Heaven.exe" })).status, 200);
  const before = await readJson<StoredMeta & { exeName?: string }>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`);
  assert.equal(before.signature, undefined);
  const fozBefore = r2.store.get(`pool/foz/${BUCKET}/${GAME_ID}.foz`);

  const resign = (body: unknown, gameId = GAME_ID, headers: Record<string, string> = AUTH) =>
    handleRequest(
      new Request(`https://cache.test/internal/pool/foz/${BUCKET}/${gameId}/resign`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
    );
  const initialSig = await signMessageHex(canonicalPoolMessage(BUCKET, GAME_ID, sha, 512, before.updatedAt));
  const good = { sha256: sha, size: 512, updatedAt: before.updatedAt, signature: initialSig, keyId: KEY_ID };

  assert.equal((await resign(good, GAME_ID, {})).status, 401);
  assert.equal((await resign({ ...good, sha256: "0".repeat(64) })).status, 409);
  assert.equal((await resign({ ...good, size: 513 })).status, 409);
  assert.equal((await resign({ ...good, signature: undefined, keyId: undefined })).status, 400);
  assert.equal((await resign({ ...good, updatedAt: undefined })).status, 400);
  assert.equal((await resign(good, "f".repeat(64))).status, 404);
  assert.equal((await resign({ ...good, signature: DUMMY_SIGNATURE })).status, 403);
  assert.equal((await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`)).signature, undefined);

  const ok = await resign(good);
  assert.equal(ok.status, 200);
  const meta = await readJson<StoredMeta & { exeName?: string }>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`);
  assert.deepEqual(meta, { ...before, signature: initialSig, keyId: KEY_ID });
  const entry = (await readJson<StoredIndex>(r2, `pool/foz/${BUCKET}/index.json`)).games[GAME_ID];
  assert.deepEqual(entry, {
    sha256: sha,
    size: 512,
    updatedAt: before.updatedAt,
    exeName: "Heaven.exe",
    signature: initialSig,
    keyId: KEY_ID,
  });
  assert.equal(r2.store.get(`pool/foz/${BUCKET}/${GAME_ID}.foz`), fozBefore, ".foz bytes must not be rewritten");

  // Re-sign with a new updatedAt updates both meta.json and index.json
  const resignedSig = await signMessageHex(canonicalPoolMessage(BUCKET, GAME_ID, sha, 512, SIGNED_AT));
  const resigned = await resign({ ...good, updatedAt: SIGNED_AT, signature: resignedSig });
  assert.equal(resigned.status, 200);
  assert.equal((await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`)).updatedAt, SIGNED_AT);
  assert.equal((await readJson<StoredIndex>(r2, `pool/foz/${BUCKET}/index.json`)).games[GAME_ID].updatedAt, SIGNED_AT);
});

test("submit accepts X-Amphora-Device and legacy X-Amphora-Gpu", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);
  const cases: Array<[Record<string, string>, string]> = [
    [{ "X-Amphora-Device": "Lenovo Legion Y700 (Adreno 830)" }, "Lenovo Legion Y700 (Adreno 830)"],
    [{ "X-Amphora-Gpu": "Adreno 830" }, "Adreno 830"],
    [{ "X-Amphora-Device": "Y700", "X-Amphora-Gpu": "Adreno 830" }, "Y700"],
  ];
  for (const [i, [headers, expected]] of cases.entries()) {
    const foz = makeFakeFoz(40 + i, 256);
    const res = await handleRequest(
      new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, { method: "POST", headers, body: foz }),
      env,
    );
    assert.equal(res.status, 202);
    const head = await r2.head(`inbox/foz/${BUCKET}/${GAME_ID}/${await sha256Hex(foz)}.foz`);
    assert.equal(head?.customMetadata?.device, expected);
  }
});

test("per-game fixes publish, serve, ETag 304, and validation", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);

  // Missing before publish
  assert.equal((await handleRequest(new Request("https://cache.test/v1/fixes/v1.meta.json"), env)).status, 404);

  const bundleBytes = new TextEncoder().encode(
    JSON.stringify({
      format: 1,
      updatedAt: SIGNED_AT,
      fixes: [
        {
          match: { steamAppId: 250900 },
          values: { "fex.tso": "off" },
          reason: "Faster archive decompression",
          source: "Y700 verified",
        },
      ],
    }),
  );
  const sha = await sha256Hex(bundleBytes);

  // Unauthorized and unsigned rejected
  assert.equal(
    (await handleRequest(new Request("https://cache.test/internal/fixes/v1", { method: "PUT", body: bundleBytes }), env))
      .status,
    401,
  );
  assert.equal(
    (
      await handleRequest(
        new Request("https://cache.test/internal/fixes/v1", {
          method: "PUT",
          headers: { Authorization: `Bearer ${env.MERGE_TOKEN}` },
          body: bundleBytes,
        }),
        env,
      )
    ).status,
    400,
  );

  // Valid signed publish
  const signature = await signMessageHex(canonicalFixesMessage(1, sha, bundleBytes.byteLength, SIGNED_AT));
  const pub = await handleRequest(
    new Request("https://cache.test/internal/fixes/v1", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${env.MERGE_TOKEN}`,
        "X-Content-Sha256": sha,
        "X-Amphora-Updated-At": SIGNED_AT,
        "X-Amphora-Signature": signature,
        "X-Amphora-Key-Id": KEY_ID,
      },
      body: bundleBytes,
    }),
    env,
  );
  assert.equal(pub.status, 200);

  // Serve meta and bundle
  const metaRes = await handleRequest(new Request("https://cache.test/v1/fixes/v1.meta.json"), env);
  assert.equal(metaRes.status, 200);
  const meta = (await metaRes.json()) as {
    format: number;
    sha256: string;
    size: number;
    updatedAt: string;
    signature: string;
    keyId: string;
  };
  assert.deepEqual(meta, {
    format: 1,
    sha256: sha,
    size: bundleBytes.byteLength,
    updatedAt: SIGNED_AT,
    signature,
    keyId: KEY_ID,
  });

  const bundleRes = await handleRequest(new Request("https://cache.test/v1/fixes/v1.json"), env);
  assert.equal(bundleRes.status, 200);
  assert.equal(bundleRes.headers.get("X-Content-Sha256"), sha);
  const etag = bundleRes.headers.get("ETag")!;
  assert.equal(etag, `"${sha}"`);
  assert.equal(
    (
      await handleRequest(
        new Request("https://cache.test/v1/fixes/v1.json", { headers: { "If-None-Match": etag } }),
        env,
      )
    ).status,
    304,
  );

  // REMOTE_DISABLED kill switch returns 503
  assert.equal(
    (
      await handleRequest(
        new Request("https://cache.test/v1/fixes/v1.meta.json"),
        { ...env, REMOTE_DISABLED: "true" },
      )
    ).status,
    503,
  );
});

test("runtime channel publish, serve, ETag 304, and protocol validation", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);

  assert.equal((await handleRequest(new Request("https://cache.test/v1/runtime/p1.meta.json"), env)).status, 404);

  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({
      format: 1,
      protocol: 1,
      id: "2026.12-m3.25",
      updatedAt: SIGNED_AT,
      runtime: {
        name: "amphora-wine-test",
        url: "https://github.com/amphora-build/amphora-engine/releases/download/amphora-wine-test/amphora-wine-test.tar.xz",
        sha256: "a".repeat(64),
        size: 1000,
        files: 10,
        bytes: 2000,
      },
      components: ["wine", "fex", "dxvk", "vkd3d", "mesa", "opengl", "audio", "media"],
      notes: "Mesa update",
    }),
  );
  const sha = await sha256Hex(manifestBytes);

  const signature = await signMessageHex(canonicalRuntimeMessage(1, 1, sha, manifestBytes.byteLength, SIGNED_AT));

  // Protocol mismatch rejected (p2 route vs protocol=1 body)
  assert.equal(
    (
      await handleRequest(
        new Request("https://cache.test/internal/runtime/p2", {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${env.MERGE_TOKEN}`,
            "X-Content-Sha256": sha,
            "X-Amphora-Updated-At": SIGNED_AT,
            "X-Amphora-Signature": signature,
            "X-Amphora-Key-Id": KEY_ID,
          },
          body: manifestBytes,
        }),
        env,
      )
    ).status,
    400,
  );

  // Valid signed publish on p1
  const pub = await handleRequest(
    new Request("https://cache.test/internal/runtime/p1", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${env.MERGE_TOKEN}`,
        "X-Content-Sha256": sha,
        "X-Amphora-Updated-At": SIGNED_AT,
        "X-Amphora-Signature": signature,
        "X-Amphora-Key-Id": KEY_ID,
      },
      body: manifestBytes,
    }),
    env,
  );
  assert.equal(pub.status, 200);

  const metaRes = await handleRequest(new Request("https://cache.test/v1/runtime/p1.meta.json"), env);
  assert.equal(metaRes.status, 200);
  const meta = (await metaRes.json()) as {
    format: number;
    protocol: number;
    id: string;
    sha256: string;
    size: number;
    updatedAt: string;
    signature: string;
    keyId: string;
  };
  assert.deepEqual(meta, {
    format: 1,
    protocol: 1,
    id: "2026.12-m3.25",
    sha256: sha,
    size: manifestBytes.byteLength,
    updatedAt: SIGNED_AT,
    signature,
    keyId: KEY_ID,
  });

  const bodyRes = await handleRequest(new Request("https://cache.test/v1/runtime/p1.json"), env);
  assert.equal(bodyRes.status, 200);
  assert.equal(bodyRes.headers.get("X-Content-Sha256"), sha);
  const etag = bodyRes.headers.get("ETag")!;
  assert.equal(
    (
      await handleRequest(
        new Request("https://cache.test/v1/runtime/p1.json", { headers: { "If-None-Match": etag } }),
        env,
      )
    ).status,
    304,
  );
  assert.equal(
    (
      await handleRequest(
        new Request("https://cache.test/v1/runtime/p1.meta.json"),
        { ...env, REMOTE_DISABLED: "true" },
      )
    ).status,
    503,
  );
});

test("verifyEd25519Signature matches scripts/test_signing.py RFC 8032 vector across key formats", async () => {
  const knownSig =
    "ba429708aca7cc6634b7838b92a76ae7cd7fdeeeb41f117a887e2d9ec329abfa" +
    "7ff0be17423b716b08355d6cfe5c5b511bccf9491512fd9a52916a8f9bef660b";
  const msg = canonicalPoolMessage(
    BUCKET,
    GAME_ID,
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    1048576,
    SIGNED_AT,
  );
  const spkiBytes = b64ToUint8(TEST_PUB_SPKI_B64);
  const rawPubBytes = spkiBytes.subarray(12);
  const rawPubHex = Array.from(rawPubBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const rawPubB64 = btoa(String.fromCharCode(...rawPubBytes));
  const pem = `-----BEGIN PUBLIC KEY-----\n${TEST_PUB_SPKI_B64}\n-----END PUBLIC KEY-----`;
  const pemEscaped = pem.replaceAll("\n", "\\n");

  for (const encoded of [TEST_PUB_SPKI_B64, pem, pemEscaped, rawPubHex, rawPubB64]) {
    const res = await verifyEd25519Signature(
      makeEnv(new MemoryR2(), { SIGNING_PUBLIC_KEYS: JSON.stringify({ [KEY_ID]: encoded }) }),
      KEY_ID,
      knownSig,
      msg,
    );
    assert.deepEqual(res, { ok: true }, `failed for format ${encoded.slice(0, 24)}`);
  }

  // Single-key SIGNING_PUBLIC_KEY fallback
  const singleRes = await verifyEd25519Signature(
    makeEnv(new MemoryR2(), { SIGNING_PUBLIC_KEYS: undefined, SIGNING_PUBLIC_KEY: TEST_PUB_SPKI_B64 }),
    KEY_ID,
    knownSig,
    msg,
  );
  assert.deepEqual(singleRes, { ok: true });
});

test("/internal/* rejects invalid, tampered, or untrusted Ed25519 signatures before writing to R2", async () => {
  const r2 = new MemoryR2();
  const env = makeEnv(r2);
  const untrustedKeypair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;

  // 1. Runtime channel: tampered signature, untrusted key, unknown keyId, unconfigured keys
  const rtBytes = new TextEncoder().encode(
    JSON.stringify({
      format: 1,
      protocol: 1,
      id: "2026.12-m3.26",
      updatedAt: SIGNED_AT,
      runtime: {
        name: "amphora-wine-good",
        url: "https://github.com/amphora-build/amphora-engine/releases/download/v1/good.tar.xz",
        sha256: "b".repeat(64),
      },
      components: ["wine", "fex"],
    }),
  );
  const rtSha = await sha256Hex(rtBytes);
  const rtValidSig = await signMessageHex(canonicalRuntimeMessage(1, 1, rtSha, rtBytes.byteLength, SIGNED_AT));
  const rtUntrustedSig = await signMessageHex(
    canonicalRuntimeMessage(1, 1, rtSha, rtBytes.byteLength, SIGNED_AT),
    untrustedKeypair.privateKey,
  );
  const rtFlippedSig = (rtValidSig[0] === "0" ? "1" : "0") + rtValidSig.slice(1);

  for (const [label, sig, keyId, targetEnv, expectedStatus] of [
    ["tampered signature", rtFlippedSig, KEY_ID, env, 403],
    ["untrusted keypair", rtUntrustedSig, KEY_ID, env, 403],
    ["unknown keyId", rtValidSig, "unknown-key-id", env, 403],
    ["unconfigured public keys", rtValidSig, KEY_ID, makeEnv(r2, { SIGNING_PUBLIC_KEYS: undefined }), 503],
  ] as const) {
    const rej = await handleRequest(
      new Request("https://cache.test/internal/runtime/p1", {
        method: "PUT",
        headers: {
          ...AUTH,
          "X-Content-Sha256": rtSha,
          "X-Amphora-Updated-At": SIGNED_AT,
          "X-Amphora-Signature": sig,
          "X-Amphora-Key-Id": keyId,
        },
        body: rtBytes,
      }),
      targetEnv,
    );
    assert.equal(rej.status, expectedStatus, `runtime: ${label}`);
    assert.equal(r2.store.has("runtime/p1.json"), false, `runtime body must not be written on ${label}`);
    assert.equal(r2.store.has("runtime/p1.meta.json"), false, `runtime meta must not be written on ${label}`);
  }

  // Valid runtime publish succeeds, then a tampered update must not poison live channel
  assert.equal(
    (
      await handleRequest(
        new Request("https://cache.test/internal/runtime/p1", {
          method: "PUT",
          headers: {
            ...AUTH,
            "X-Content-Sha256": rtSha,
            "X-Amphora-Updated-At": SIGNED_AT,
            "X-Amphora-Signature": rtValidSig,
            "X-Amphora-Key-Id": KEY_ID,
          },
          body: rtBytes,
        }),
        env,
      )
    ).status,
    200,
  );
  const evilRtBytes = new TextEncoder().encode(
    JSON.stringify({
      format: 1,
      protocol: 1,
      id: "2026.12-evil",
      updatedAt: SIGNED_AT,
      runtime: {
        name: "evil",
        url: "https://evil.example/evil.tar.xz",
        sha256: "f".repeat(64),
      },
      components: [],
    }),
  );
  const evilRtRes = await handleRequest(
    new Request("https://cache.test/internal/runtime/p1", {
      method: "PUT",
      headers: {
        ...AUTH,
        "X-Amphora-Updated-At": SIGNED_AT,
        "X-Amphora-Signature": rtValidSig, // valid signature for rtBytes, NOT evilRtBytes
        "X-Amphora-Key-Id": KEY_ID,
      },
      body: evilRtBytes,
    }),
    env,
  );
  assert.equal(evilRtRes.status, 403);
  assert.equal((await readJson<{ id: string }>(r2, "runtime/p1.meta.json")).id, "2026.12-m3.26");

  // 2. Per-game fixes channel: tampered signature & untrusted keypair rejected before R2 write
  const fixesBytes = new TextEncoder().encode(JSON.stringify({ format: 1, updatedAt: SIGNED_AT, fixes: [] }));
  const fixesSha = await sha256Hex(fixesBytes);
  const fixesUntrustedSig = await signMessageHex(
    canonicalFixesMessage(1, fixesSha, fixesBytes.byteLength, SIGNED_AT),
    untrustedKeypair.privateKey,
  );
  const fixesBad = await handleRequest(
    new Request("https://cache.test/internal/fixes/v1", {
      method: "PUT",
      headers: {
        ...AUTH,
        "X-Content-Sha256": fixesSha,
        "X-Amphora-Updated-At": SIGNED_AT,
        "X-Amphora-Signature": fixesUntrustedSig,
        "X-Amphora-Key-Id": KEY_ID,
      },
      body: fixesBytes,
    }),
    env,
  );
  assert.equal(fixesBad.status, 403);
  assert.equal(r2.store.has("fixes/v1.json"), false);
  assert.equal(r2.store.has("fixes/v1.meta.json"), false);

  // 3. Pool PUT (both streaming and buffered paths) rejects invalid signature before writing .foz/meta/index
  const foz = makeFakeFoz(55, 256);
  const fozSha = await sha256Hex(foz);
  const poolStreamBad = await putPool(env, foz, {
    "Content-Length": String(foz.byteLength),
    "X-Content-Sha256": fozSha,
    "X-Amphora-Updated-At": SIGNED_AT,
    "X-Amphora-Signature": DUMMY_SIGNATURE,
    "X-Amphora-Key-Id": KEY_ID,
  });
  assert.equal(poolStreamBad.status, 403);
  assert.equal(r2.store.has(`pool/foz/${BUCKET}/${GAME_ID}.foz`), false);
  assert.equal(r2.store.has(`pool/foz/${BUCKET}/${GAME_ID}.meta.json`), false);
  assert.equal(r2.store.has(`pool/foz/${BUCKET}/index.json`), false);

  const poolBufferedBad = await putPool(env, foz, {
    "X-Amphora-Updated-At": SIGNED_AT,
    "X-Amphora-Signature": DUMMY_SIGNATURE,
    "X-Amphora-Key-Id": KEY_ID,
  });
  assert.equal(poolBufferedBad.status, 403);
  assert.equal(r2.store.has(`pool/foz/${BUCKET}/${GAME_ID}.foz`), false);
});

test("writePoolMeta retries on concurrent stale-etag index.json updates with zero dropped entries", async () => {
  const indexKey = `pool/foz/${BUCKET}/index.json`;
  let conditionalConflicts = 0;

  // Barrier coordinates concurrent writers so they observe the exact same pre-write index.json state
  // (first both see missing index.json, then four concurrent writers all see the same existing etag).
  class ContendedR2 extends MemoryR2 {
    barrierTarget = 0;
    barrierArrived = 0;
    barrierRelease: (() => void) | null = null;
    barrierPromise: Promise<void> | null = null;
    alwaysRejectIndexPut = false;

    armBarrier(count: number) {
      this.barrierTarget = count;
      this.barrierArrived = 0;
      this.barrierPromise = new Promise<void>((resolve) => {
        this.barrierRelease = resolve;
      });
    }

    override async get(key: string) {
      const res = await super.get(key);
      if (key === indexKey && this.barrierTarget > 0) {
        this.barrierArrived++;
        if (this.barrierArrived >= this.barrierTarget) {
          this.barrierTarget = 0;
          this.barrierRelease?.();
        } else {
          await this.barrierPromise;
        }
      }
      return res;
    }

    override async put(
      key: string,
      value: Uint8Array | string | ArrayBuffer | ReadableStream<Uint8Array>,
      opts?: {
        sha256?: string;
        customMetadata?: Record<string, string>;
        httpMetadata?: Record<string, string>;
        onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
      },
    ) {
      if (key === indexKey && this.alwaysRejectIndexPut && opts?.onlyIf) {
        conditionalConflicts++;
        return null;
      }
      const res = await super.put(key, value, opts);
      if (key === indexKey && res === null) {
        conditionalConflicts++;
      }
      return res;
    }
  }

  const r2 = new ContendedR2();
  const env = makeEnv(r2);
  const makeMeta = (idx: number): PoolMeta => ({
    gameId: idx.toString(16).padStart(64, "0"),
    bucket: BUCKET,
    sha256: idx.toString(16).padStart(64, "a"),
    size: 1000 + idx,
    updatedAt: SIGNED_AT,
    submissions: 1,
    exeName: `Game${idx}.exe`,
  });

  // Phase 1: Creation race (two writers both read index.json === null and race on etagDoesNotMatch: "*")
  r2.armBarrier(2);
  await Promise.all([writePoolMeta(env, makeMeta(1)), writePoolMeta(env, makeMeta(2))]);
  assert.ok(conditionalConflicts >= 1, "expected at least one creation-race CAS retry");

  // Phase 2: Concurrent stale-etag update race (4 writers all read the same etag and race on etagMatches)
  const conflictsBeforePhase2 = conditionalConflicts;
  r2.armBarrier(4);
  await Promise.all([
    writePoolMeta(env, makeMeta(3)),
    writePoolMeta(env, makeMeta(4)),
    writePoolMeta(env, makeMeta(5)),
    writePoolMeta(env, makeMeta(6)),
  ]);
  assert.ok(conditionalConflicts > conflictsBeforePhase2, "expected stale-etag CAS retries in phase 2");

  const finalIndex = await readJson<StoredIndex>(r2, indexKey);
  assert.equal(Object.keys(finalIndex.games).length, 6, "all 6 concurrent entries must be preserved");
  for (let i = 1; i <= 6; i++) {
    const id = i.toString(16).padStart(64, "0");
    assert.equal(finalIndex.games[id]?.size, 1000 + i);
  }

  // Phase 3: Persistent conflict exhausts bounded retries -> PoolIndexConflictError / HTTP 409
  r2.alwaysRejectIndexPut = true;
  await assert.rejects(() => writePoolMeta(env, makeMeta(7)), PoolIndexConflictError);

  const conflictRes = await putPool(env, makeFakeFoz(88, 128), {});
  assert.equal(conflictRes.status, 409);
});

test("wrangler.toml configures production SIGNING_PUBLIC_KEYS matching amphora-cache-2026-12", async () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const match = toml.match(/^SIGNING_PUBLIC_KEYS\s*=\s*'([^']+)'/m);
  assert.ok(match, "SIGNING_PUBLIC_KEYS must be configured under [vars] in wrangler.toml");

  const env = makeEnv(new MemoryR2(), { SIGNING_PUBLIC_KEYS: match[1] });
  // Public signature vector from live /v1/runtime/p1.meta.json (2026.12-m3.24)
  const verified = await verifyEd25519Signature(
    env,
    KEY_ID,
    "170acdcc55e0396d679447d2587f1f42125c4b1c72f5dbb18bde1235bca5ab5dc2074e8679a23ccfe98ce30581558db009c195ba643d63f1d514eabd5cf43503",
    canonicalRuntimeMessage(
      1,
      1,
      "06847a6e19fa8b124278ef6fdc2541a7a317667f2325340de7ca2a7ae2dcca76",
      956,
      "2026-12-10T07:21:34Z",
    ),
  );
  assert.deepEqual(verified, { ok: true });
});

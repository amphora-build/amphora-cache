import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest, hasFozMagic, sha256Hex, type Env } from "../src/index.ts";

class MemoryR2 {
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
      httpEtag: entry.etag,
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
      httpEtag: entry.etag,
      customMetadata: entry.customMetadata,
    };
  }

  async put(
    key: string,
    value: Uint8Array | string | ArrayBuffer | ReadableStream<Uint8Array>,
    opts?: { sha256?: string; customMetadata?: Record<string, string>; httpMetadata?: Record<string, string> },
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
    this.store.set(key, {
      bytes,
      customMetadata: opts?.customMetadata,
      httpMetadata: opts?.httpMetadata,
      etag: `"${sha.slice(0, 16)}"`,
    });
    return { key, size: bytes.byteLength };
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
        self.store.set(key, {
          bytes: merged,
          customMetadata: up.customMetadata,
          httpMetadata: up.httpMetadata,
          etag: `"${sha.slice(0, 16)}"`,
        });
        self.uploads.delete(uploadId);
        return { key, size: merged.byteLength };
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

function makeEnv(r2 = new MemoryR2()): Env {
  return {
    CACHE_BUCKET: r2 as unknown as R2Bucket,
    MERGE_TOKEN: "test-merge-secret",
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
const SIGNATURE = "ab".repeat(64);
const KEY_ID = "amphora-cache-2026-12";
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

  const res = await putPool(env, foz, {
    "Content-Length": String(foz.byteLength),
    "X-Content-Sha256": sha,
    "X-Amphora-Updated-At": SIGNED_AT,
    "X-Amphora-Signature": SIGNATURE.toUpperCase(),
    "X-Amphora-Key-Id": KEY_ID,
  });
  assert.equal(res.status, 200);

  const meta = await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`);
  assert.deepEqual(
    { sha256: meta.sha256, size: meta.size, updatedAt: meta.updatedAt, signature: meta.signature, keyId: meta.keyId },
    { sha256: sha, size: 512, updatedAt: SIGNED_AT, signature: SIGNATURE, keyId: KEY_ID },
  );
  const entry = (await readJson<StoredIndex>(r2, `pool/foz/${BUCKET}/index.json`)).games[GAME_ID];
  assert.deepEqual(entry, { sha256: sha, size: 512, updatedAt: SIGNED_AT, signature: SIGNATURE, keyId: KEY_ID });

  // Public endpoints expose the signed metadata
  const pubMeta = await handleRequest(new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}.meta.json`), env);
  assert.equal(((await pubMeta.json()) as StoredMeta).signature, SIGNATURE);

  // Malformed signing input is rejected before anything is written
  for (const bad of [
    { "X-Amphora-Updated-At": SIGNED_AT, "X-Amphora-Signature": "ab".repeat(63), "X-Amphora-Key-Id": KEY_ID },
    { "X-Amphora-Updated-At": SIGNED_AT, "X-Amphora-Signature": SIGNATURE },
    { "X-Amphora-Signature": SIGNATURE, "X-Amphora-Key-Id": KEY_ID },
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
  assert.ok(r2.uploads.has(uploadId), "invalid signature must be rejected before completing the upload");

  const compRes = await complete({ updatedAt: SIGNED_AT, signature: SIGNATURE, keyId: KEY_ID });
  assert.equal(compRes.status, 200);

  const meta = await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`);
  assert.equal(meta.updatedAt, SIGNED_AT);
  assert.equal(meta.signature, SIGNATURE);
  assert.equal(meta.keyId, KEY_ID);
  assert.equal(meta.submissions, 2);
  const entry = (await readJson<StoredIndex>(r2, `pool/foz/${BUCKET}/index.json`)).games[GAME_ID];
  assert.deepEqual(entry, { sha256: sha, size: 1024, updatedAt: SIGNED_AT, signature: SIGNATURE, keyId: KEY_ID });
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
  const good = { sha256: sha, size: 512, updatedAt: before.updatedAt, signature: SIGNATURE, keyId: KEY_ID };

  assert.equal((await resign(good, GAME_ID, {})).status, 401);
  assert.equal((await resign({ ...good, sha256: "0".repeat(64) })).status, 409);
  assert.equal((await resign({ ...good, size: 513 })).status, 409);
  assert.equal((await resign({ ...good, signature: undefined, keyId: undefined })).status, 400);
  assert.equal((await resign({ ...good, updatedAt: undefined })).status, 400);
  assert.equal((await resign(good, "f".repeat(64))).status, 404);
  assert.equal((await readJson<StoredMeta>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`)).signature, undefined);

  const ok = await resign(good);
  assert.equal(ok.status, 200);
  const meta = await readJson<StoredMeta & { exeName?: string }>(r2, `pool/foz/${BUCKET}/${GAME_ID}.meta.json`);
  assert.deepEqual(meta, { ...before, signature: SIGNATURE, keyId: KEY_ID });
  const entry = (await readJson<StoredIndex>(r2, `pool/foz/${BUCKET}/index.json`)).games[GAME_ID];
  assert.deepEqual(entry, {
    sha256: sha,
    size: 512,
    updatedAt: before.updatedAt,
    exeName: "Heaven.exe",
    signature: SIGNATURE,
    keyId: KEY_ID,
  });
  assert.equal(r2.store.get(`pool/foz/${BUCKET}/${GAME_ID}.foz`), fozBefore, ".foz bytes must not be rewritten");

  // Re-sign with a new updatedAt updates both meta.json and index.json
  const resigned = await resign({ ...good, updatedAt: SIGNED_AT });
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
  const pub = await handleRequest(
    new Request("https://cache.test/internal/fixes/v1", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${env.MERGE_TOKEN}`,
        "X-Content-Sha256": sha,
        "X-Amphora-Updated-At": SIGNED_AT,
        "X-Amphora-Signature": SIGNATURE,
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
    signature: SIGNATURE,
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
            "X-Amphora-Signature": SIGNATURE,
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
        "X-Amphora-Signature": SIGNATURE,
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
    signature: SIGNATURE,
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

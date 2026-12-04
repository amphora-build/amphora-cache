import assert from "node:assert/strict";
import test from "node:test";
import {
  countLeadingZeroBits,
  handleRequest,
  hasFozMagic,
  issueChallenge,
  sha256Bytes,
  sha256Hex,
  type Env,
} from "../src/index.ts";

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
    value: Uint8Array | string | ArrayBuffer,
    opts?: { customMetadata?: Record<string, string>; httpMetadata?: Record<string, string> },
  ) {
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : value instanceof Uint8Array
          ? value
          : new Uint8Array(value);
    const sha = await sha256Hex(bytes);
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

  // /internal/stats reports pool count and bytes
  const statsRes = await handleRequest(
    new Request("https://cache.test/internal/stats", {
      headers: { Authorization: "Bearer test-merge-secret" },
    }),
    env,
  );
  assert.equal(statsRes.status, 200);
  const stats = (await statsRes.json()) as { poolGames: number; poolBytes: number; pendingInbox: number };
  assert.equal(stats.poolGames, 1);
  assert.equal(stats.poolBytes, 512);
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

test("PoW challenge rejects missing/wrong nonce and accepts valid proof", async () => {
  const r2 = new MemoryR2();
  const env: Env = { ...makeEnv(r2), CHALLENGE_SECRET: "pow-test-secret" };
  const foz = makeFakeFoz(11, 128);
  const fozSha = await sha256Hex(foz);

  // Missing PoW rejected with 403
  const missing = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, { method: "POST", body: foz }),
    env,
  );
  assert.equal(missing.status, 403);

  // Issue low-difficulty challenge for fast test & solve it
  const issued = await issueChallenge("pow-test-secret", "local", 8);
  let nonce = "0";
  for (let i = 0; i < 50_000; i++) {
    const candidate = i.toString(36);
    const digest = await sha256Bytes(new TextEncoder().encode(`${issued.challenge}:${fozSha}:${candidate}`));
    if (countLeadingZeroBits(digest) >= 8) {
      nonce = candidate;
      break;
    }
  }

  // Wrong IP rejected
  const wrongIp = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "1.2.3.4",
        "X-Amphora-Challenge": issued.challenge,
        "X-Amphora-Nonce": nonce,
      },
      body: foz,
    }),
    env,
  );
  assert.equal(wrongIp.status, 403);

  // Valid PoW accepted
  const ok = await handleRequest(
    new Request(`https://cache.test/v1/foz/${BUCKET}/${GAME_ID}/submit`, {
      method: "POST",
      headers: {
        "X-Amphora-Challenge": issued.challenge,
        "X-Amphora-Nonce": nonce,
      },
      body: foz,
    }),
    env,
  );
  assert.equal(ok.status, 202);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanGameTitle,
  handleArtworkRequest,
  isLikelyNonGame,
  titleMatchScore,
  type ArtworkEnv,
  type ArtworkLookupResult,
  type ArtworkSearchResponse,
  type FetchLike,
} from "../src/artwork.ts";

class FakeR2 {
  store = new Map<string, string>();
  async get(key: string) {
    const val = this.store.get(key);
    if (!val) return null;
    return {
      async json() {
        return JSON.parse(val);
      },
    };
  }
  async put(key: string, val: string) {
    this.store.set(key, val);
  }
}

function makeEnv(extra?: Partial<ArtworkEnv>): { env: ArtworkEnv; r2: FakeR2 } {
  const r2 = new FakeR2();
  return {
    r2,
    env: {
      CACHE_BUCKET: r2 as unknown as R2Bucket,
      STEAMGRIDDB_API_KEY: "test-secret-key",
      ...extra,
    },
  };
}

test("cleanGameTitle & isLikelyNonGame filter test binaries and clean suffixes", () => {
  assert.equal(cleanGameTitle("AIO-Graphics-Test-64bit.exe"), "AIO-Graphics-Test");
  assert.equal(cleanGameTitle("Hollow_Knight [GOG] (v1.5.78)"), "Hollow Knight");
  assert.equal(isLikelyNonGame("hello64"), true);
  assert.equal(isLikelyNonGame("AIO-Graphics-Test-64bit.exe"), true);
  assert.equal(isLikelyNonGame("audiotest32"), true);
  assert.equal(isLikelyNonGame("Dyson Sphere Program"), false);
  assert.equal(isLikelyNonGame("命运石之门"), false);
  assert.ok(titleMatchScore("Dyson Sphere Program", "Dyson Sphere Program") === 1);
  assert.ok(titleMatchScore("Steins;Gate", "STEINS;GATE") >= 0.98);
});

test("lookup rejects non-game binary with zero upstream calls", async () => {
  const { env } = makeEnv();
  let calls = 0;
  const mockFetch: FetchLike = async () => {
    calls++;
    return new Response(null, { status: 404 });
  };
  const res = await handleArtworkRequest(
    new Request("https://cache.amphora.build/v1/artwork/lookup?title=hello64&exe=hello64.exe"),
    env,
    mockFetch,
  );
  assert.ok(res);
  assert.equal(res.status, 200);
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, false);
  assert.equal(calls, 0);
});

test("lookup by Steam appId fills missing hero/logo from SteamGridDB and caches JSON in R2", async () => {
  const { env, r2 } = makeEnv();
  let calls = 0;
  const mockFetch: FetchLike = async (input, init) => {
    calls++;
    const u = String(input);
    if (init?.method === "HEAD" && u.endsWith("/1366540/header.jpg")) return new Response(null, { status: 200 });
    if (init?.method === "HEAD" && u.includes("/1366540/")) return new Response(null, { status: 404 });
    if (u.endsWith("/games/steam/1366540")) {
      assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer test-secret-key");
      return Response.json({ success: true, data: { id: 5254659, name: "Dyson Sphere Program" } });
    }
    if (u.includes("/heroes/game/5254659")) {
      return Response.json({
        success: true,
        data: [
          { url: "https://cdn2.steamgriddb.com/hero/bad.png", nsfw: true, upvotes: 99 },
          { url: "https://cdn2.steamgriddb.com/hero/good.jpg", nsfw: false, upvotes: 12 },
        ],
      });
    }
    if (u.includes("/logos/game/5254659")) {
      return Response.json({
        success: true,
        data: [{ url: "https://cdn2.steamgriddb.com/logo/dsp.png", nsfw: false, upvotes: 8 }],
      });
    }
    return new Response(null, { status: 404 });
  };

  const res1 = await handleArtworkRequest(
    new Request("https://cache.amphora.build/v1/artwork/lookup?appId=1366540"),
    env,
    mockFetch,
  );
  assert.ok(res1);
  assert.equal(res1.headers.get("X-Artwork-Cache"), "miss");
  const data = (await res1.json()) as ArtworkLookupResult;
  assert.equal(data.matched, true);
  assert.equal(data.source, "mixed");
  assert.equal(data.coverUrl, "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1366540/header.jpg");
  assert.equal(data.heroUrl, "https://cdn2.steamgriddb.com/hero/good.jpg");
  assert.equal(data.logoUrl, "https://cdn2.steamgriddb.com/logo/dsp.png");
  assert.equal(r2.store.has("artwork/v1/lookup/app-1366540.json"), true);

  // Second request hits R2 JSON cache with 0 upstream calls
  const prevCalls = calls;
  const res2 = await handleArtworkRequest(
    new Request("https://cache.amphora.build/v1/artwork/lookup?appId=1366540"),
    env,
    mockFetch,
  );
  assert.ok(res2);
  assert.equal(res2.headers.get("X-Artwork-Cache"), "r2");
  assert.equal(calls, prevCalls);
});

test("lookup resolves CJK Galgame via VNDB with strict SFW filter and merges SGDB logo", async () => {
  const { env } = makeEnv();
  const mockFetch: FetchLike = async (input) => {
    const u = String(input);
    if (u.includes("storesearch")) return Response.json({ items: [] });
    if (u.includes("api.vndb.org/kana/vn")) {
      return Response.json({
        results: [
          {
            id: "v2002",
            title: "Steins;Gate",
            alttitle: "シュタインズ・ゲート",
            titles: [{ title: "命运石之门", lang: "zh-Hans" }],
            image: { url: "https://t.vndb.org/cv/nsfw.jpg", sexual: 1.5, violence: 0 },
            screenshots: [
              { url: "https://t.vndb.org/sf/nsfw_cg.jpg", dims: [1280, 720], sexual: 1.8, violence: 0 },
              { url: "https://t.vndb.org/sf/lab.jpg", dims: [1280, 720], sexual: 0, violence: 0 },
            ],
          },
        ],
      });
    }
    if (u.includes("/search/autocomplete/Steins%3BGate")) {
      return Response.json({ success: true, data: [{ id: 1234, name: "Steins;Gate" }] });
    }
    if (u.includes("/search/autocomplete/")) {
      return Response.json({ success: true, data: [] });
    }
    if (u.includes("/logos/game/1234")) {
      return Response.json({
        success: true,
        data: [{ url: "https://cdn2.steamgriddb.com/logo/sg.png", nsfw: false, upvotes: 20 }],
      });
    }
    if (u.includes("/heroes/game/1234") || u.includes("/grids/game/1234")) {
      return Response.json({ success: true, data: [] });
    }
    return new Response(null, { status: 404 });
  };

  const res = await handleArtworkRequest(
    new Request("https://cache.amphora.build/v1/artwork/lookup?title=%E5%91%BD%E8%BF%90%E7%9F%B3%E4%B9%8B%E9%97%A8"),
    env,
    mockFetch,
  );
  assert.ok(res);
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, true);
  assert.equal(body.vndbId, "v2002");
  assert.equal(body.heroUrl, "https://t.vndb.org/sf/lab.jpg"); // SFW screenshot picked, NSFW rejected!
  assert.equal(body.logoUrl, "https://cdn2.steamgriddb.com/logo/sg.png"); // Merged from SGDB!
});

test("search merges Steam, SteamGridDB, and VNDB deduplicated results", async () => {
  const { env } = makeEnv();
  const mockFetch: FetchLike = async (input) => {
    const u = String(input);
    if (u.includes("storesearch")) {
      return Response.json({ items: [{ id: 367520, name: "Hollow Knight" }] });
    }
    if (u.includes("/search/autocomplete/")) {
      return Response.json({
        success: true,
        data: [
          { id: 100, name: "Hollow Knight" },
          { id: 101, name: "Hollow Knight: Silksong" },
        ],
      });
    }
    if (u.includes("/grids/game/101")) {
      return Response.json({
        success: true,
        data: [{ url: "https://cdn2.steamgriddb.com/grid/silksong.png", width: 920, height: 430, nsfw: false }],
      });
    }
    if (u.includes("api.vndb.org")) {
      return Response.json({ results: [] });
    }
    return new Response(null, { status: 404 });
  };

  const res = await handleArtworkRequest(
    new Request("https://cache.amphora.build/v1/artwork/search?q=Hollow%20Knight"),
    env,
    mockFetch,
  );
  assert.ok(res);
  assert.equal(res.status, 200);
  const body = (await res.json()) as ArtworkSearchResponse;
  assert.equal(body.results.length, 2);
  assert.equal(body.results[0].source, "steam");
  assert.equal(body.results[1].source, "steamgriddb");
  assert.equal(body.results[1].coverUrl, "https://cdn2.steamgriddb.com/grid/silksong.png");
});

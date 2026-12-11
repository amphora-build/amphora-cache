import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanGameTitle,
  handleArtworkWorkerRequest,
  isLikelyNonGame,
  titleMatchScore,
  type ArtworkEnv,
  type ArtworkLookupResult,
  type ArtworkSearchResponse,
  type FetchLike,
} from "../src/index.ts";

function makeEnv(extra?: Partial<ArtworkEnv>): ArtworkEnv {
  return {
    STEAMGRIDDB_API_KEY: "test-secret-key",
    ...extra,
  };
}

test("health reports isolated amphora-artwork worker", async () => {
  const res = await handleArtworkWorkerRequest(new Request("https://artwork.amphora.build/health"), makeEnv());
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; service: string; sgdbConfigured: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.service, "amphora-artwork");
  assert.equal(body.sgdbConfigured, true);
});

test("cleanGameTitle & isLikelyNonGame filter test binaries and clean CJK/scene suffixes", () => {
  assert.equal(cleanGameTitle("AIO-Graphics-Test-64bit.exe"), "AIO-Graphics-Test");
  assert.equal(cleanGameTitle("Hollow_Knight [GOG] (v1.5.78)"), "Hollow Knight");
  assert.equal(cleanGameTitle("【默示汉化组】千恋万花 v1.2 硬盘版"), "千恋万花");
  assert.equal(cleanGameTitle("[240726][Yuzusoft] Tenshi Souzou RE-BOOT! [CHS]"), "Tenshi Souzou RE-BOOT!");
  assert.equal(cleanGameTitle("Hollow.Knight.v1.5.78-RUNE"), "Hollow Knight");
  assert.equal(cleanGameTitle("S.T.A.L.K.E.R."), "S.T.A.L.K.E.R.");
  assert.equal(isLikelyNonGame("hello64"), true);
  assert.equal(isLikelyNonGame("AIO-Graphics-Test-64bit.exe"), true);
  assert.equal(isLikelyNonGame("audiotest32"), true);
  assert.equal(isLikelyNonGame("Dyson Sphere Program"), false);
  assert.equal(isLikelyNonGame("命运石之门"), false);
  assert.ok(titleMatchScore("Dyson Sphere Program", "Dyson Sphere Program") === 1);
  assert.ok(titleMatchScore("Steins;Gate", "STEINS;GATE") >= 0.98);
});

test("lookup rejects non-game binary with zero upstream calls", async () => {
  let calls = 0;
  const mockFetch: FetchLike = async () => {
    calls++;
    return new Response(null, { status: 404 });
  };
  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?title=hello64&exe=hello64.exe"),
    makeEnv(),
    mockFetch,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, false);
  assert.equal(calls, 0);
});

test("lookup by Steam appId fills missing hero/logo from SteamGridDB without touching R2", async () => {
  const mockFetch: FetchLike = async (input, init) => {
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
          { url: "https://cdn2.steamgriddb.com/hero/meme.png", humor: true, upvotes: 99 },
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

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?appId=1366540"),
    makeEnv(),
    mockFetch,
  );
  assert.equal(res.status, 200);
  const data = (await res.json()) as ArtworkLookupResult;
  assert.equal(data.matched, true);
  assert.equal(data.source, "mixed");
  assert.equal(data.coverUrl, "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1366540/header.jpg");
  assert.equal(data.heroUrl, "https://cdn2.steamgriddb.com/hero/good.jpg");
  assert.equal(data.logoUrl, "https://cdn2.steamgriddb.com/logo/dsp.png");
});

test("lookup resolves CJK Galgame via VNDB without strict SFW blocking and merges SGDB logo", async () => {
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
            image: { url: "https://t.vndb.org/cv/cover.jpg", dims: [600, 840], sexual: 1.5, violence: 0 },
            screenshots: [
              { url: "https://t.vndb.org/sf/cg.jpg", dims: [1280, 720], sexual: 1.8, violence: 0 },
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

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?title=%E5%91%BD%E8%BF%90%E7%9F%B3%E4%B9%8B%E9%97%A8"),
    makeEnv(),
    mockFetch,
  );
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, true);
  assert.equal(body.vndbId, "v2002");
  assert.equal(body.coverUrl, "https://t.vndb.org/cv/cover.jpg");
  assert.equal(body.heroUrl, "https://t.vndb.org/sf/cg.jpg");
  assert.equal(body.logoUrl, "https://cdn2.steamgriddb.com/logo/sg.png");
});

test("Latin Steam match skips VNDB completely to preserve VNDB rate limit", async () => {
  let vndbCalls = 0;
  const mockFetch: FetchLike = async (input, init) => {
    const u = String(input);
    if (u.includes("api.vndb.org")) {
      vndbCalls++;
      return Response.json({ results: [] });
    }
    if (u.includes("storesearch")) {
      return Response.json({ items: [{ id: 367520, name: "Hollow Knight" }] });
    }
    if (u.includes("/search/autocomplete/")) {
      return Response.json({ success: true, data: [] });
    }
    if (init?.method === "HEAD" && u.includes("/367520/")) {
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?title=Hollow%20Knight"),
    makeEnv(),
    mockFetch,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, true);
  assert.equal(body.steamAppId, 367520);
  assert.equal(vndbCalls, 0);
});

test("VNDB 429 degrades gracefully with no-store instead of caching a false miss", async () => {
  const mockFetch: FetchLike = async (input) => {
    const u = String(input);
    if (u.includes("storesearch")) return Response.json({ items: [] });
    if (u.includes("/search/autocomplete/")) return Response.json({ success: true, data: [] });
    if (u.includes("api.vndb.org/kana/vn")) {
      return new Response("Throttled", { status: 429, headers: { "Retry-After": "60" } });
    }
    return new Response(null, { status: 404 });
  };

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?title=%E5%91%BD%E8%BF%90%E7%9F%B3%E4%B9%8B%E9%97%A8"),
    makeEnv(),
    mockFetch,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, false);
});

test("search merges Steam, SteamGridDB, and VNDB deduplicated results", async () => {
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

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/search?q=Hollow%20Knight"),
    makeEnv(),
    mockFetch,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as ArtworkSearchResponse;
  assert.equal(body.results.length, 2);
  assert.equal(body.results[0].source, "steam");
  assert.equal(body.results[1].source, "steamgriddb");
  assert.equal(body.results[1].coverUrl, "https://cdn2.steamgriddb.com/grid/silksong.png");
});

test("VNDB searchrank + aliases match CJK nicknames and chain English title to SteamGridDB", async () => {
  let sawSearchRank = false;
  let sawAliasesField = false;
  const mockFetch: FetchLike = async (input, init) => {
    const u = String(input);
    if (u.includes("storesearch")) return Response.json({ items: [] });
    if (u.includes("api.vndb.org/kana/vn")) {
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as { sort?: string; fields?: string };
      sawSearchRank = reqBody.sort === "searchrank";
      sawAliasesField = Boolean(reqBody.fields?.includes("aliases"));
      return Response.json({
        results: [
          {
            id: "v16044",
            title: "Sanoba Witch",
            alttitle: "サノバウィッチ",
            aliases: ["魔女的夜宴"],
            titles: [{ title: "Sabbat of the Witch", lang: "en" }],
            image: { url: "https://t.vndb.org/cv/sanoba.jpg", dims: [600, 840] },
          },
        ],
      });
    }
    if (u.includes("/search/autocomplete/Sanoba%20Witch")) {
      return Response.json({ success: true, data: [] });
    }
    if (u.includes("/search/autocomplete/Sabbat%20of%20the%20Witch")) {
      return Response.json({ success: true, data: [{ id: 8888, name: "Sabbat of the Witch" }] });
    }
    if (u.includes("/search/autocomplete/")) {
      return Response.json({ success: true, data: [] });
    }
    if (u.includes("/heroes/game/8888")) {
      return Response.json({
        success: true,
        data: [{ url: "https://cdn2.steamgriddb.com/hero/sabbat.jpg", upvotes: 10 }],
      });
    }
    if (u.includes("/logos/game/8888")) {
      return Response.json({
        success: true,
        data: [{ url: "https://cdn2.steamgriddb.com/logo/sabbat.png", upvotes: 10 }],
      });
    }
    if (u.includes("/grids/game/8888")) {
      return Response.json({ success: true, data: [] });
    }
    return new Response(null, { status: 404 });
  };

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?title=%E3%80%90%E6%9F%9A%E5%AD%90%E7%A4%BE%E3%80%91%E9%AD%94%E5%A5%B3%E7%9A%84%E5%A4%9C%E5%AE%B4%20%E7%A1%AC%E7%9B%98%E7%89%88"),
    makeEnv(),
    mockFetch,
  );
  assert.equal(res.status, 200);
  assert.equal(sawSearchRank, true);
  assert.equal(sawAliasesField, true);
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, true);
  assert.equal(body.vndbId, "v16044");
  assert.equal(body.sgdbId, 8888);
  assert.equal(body.heroUrl, "https://cdn2.steamgriddb.com/hero/sabbat.jpg");
  assert.equal(body.logoUrl, "https://cdn2.steamgriddb.com/logo/sabbat.png");
});

test("Bangumi CJK fallback catches non-VN games missed by Steam/SGDB/VNDB", async () => {
  const mockFetch: FetchLike = async (input) => {
    const u = String(input);
    if (u.includes("storesearch")) return Response.json({ items: [] });
    if (u.includes("/search/autocomplete/")) return Response.json({ success: true, data: [] });
    if (u.includes("api.vndb.org")) return Response.json({ results: [] });
    if (u.includes("api.bgm.tv/v0/search/subjects")) {
      return Response.json({
        data: [
          {
            id: 226254,
            name: "ランス10",
            name_cn: "兰斯10",
            images: { large: "https://lain.bgm.tv/pic/cover/l/rance10.jpg" },
          },
        ],
      });
    }
    return new Response(null, { status: 404 });
  };

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?title=%E5%85%B0%E6%96%AF10"),
    makeEnv(),
    mockFetch,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, true);
  assert.equal(body.source, "bangumi");
  assert.equal(body.bangumiId, 226254);
  assert.equal(body.coverUrl, "https://lain.bgm.tv/pic/cover/l/rance10.jpg");
});

test("titleMatchScore handles subtitles, bilingual Steam titles, NFKC digits, and penalizes demos/OSTs", () => {
  assert.ok(titleMatchScore("太吾绘卷", "太吾绘卷：天幕心帷") >= 0.85);
  assert.ok(titleMatchScore("The Witcher 3", "The Witcher 3: Wild Hunt") >= 0.85);
  assert.ok(titleMatchScore("暖雪", "暖雪 Warm Snow") >= 0.9);
  assert.ok(titleMatchScore("幻兽帕鲁", "Palworld / 幻兽帕鲁") >= 0.95);
  assert.ok(titleMatchScore("仁王2", "仁王２ Complete Edition") >= 0.9);
  assert.ok(titleMatchScore("烟火", "生生不息：烟火") < 0.6);
  assert.ok(titleMatchScore("千恋万花", "千恋＊万花 体验版") < 0.6);
  assert.ok(titleMatchScore("戴森球计划", "戴森球计划 - 原声音轨") < 0.6);
  assert.ok(titleMatchScore("黑神话：悟空", "黑神话：悟空 豪华升级包") < 0.6);
  assert.ok(titleMatchScore("Hollow Knight", "Hollow Knight") > titleMatchScore("Hollow Knight", "Hollow Knight: Silksong"));
});

test("Steam storesearch routes CJK/Japanese/English locales and matches Chinese subtitle titles", async () => {
  const seenUrls: string[] = [];
  const mockFetch: FetchLike = async (input, init) => {
    const u = String(input);
    if (u.includes("storesearch")) {
      seenUrls.push(u);
      if (u.includes("l=schinese&cc=US")) {
        return Response.json({ items: [{ id: 838350, name: "太吾绘卷：天幕心帷" }] });
      }
      return Response.json({ items: [] });
    }
    if (init?.method === "HEAD" && u.includes("/838350/")) return new Response(null, { status: 200 });
    if (u.includes("api.vndb.org")) return Response.json({ results: [] });
    if (u.includes("/search/autocomplete/")) return Response.json({ success: true, data: [] });
    return new Response(null, { status: 404 });
  };

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?title=%E5%A4%AA%E5%90%BE%E7%BB%98%E5%8D%B7"),
    makeEnv(),
    mockFetch,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(body.matched, true);
  assert.equal(body.source, "steam");
  assert.equal(body.steamAppId, 838350);
  assert.ok(seenUrls.some((u) => u.includes("l=schinese&cc=US")));

  // Japanese kana routes to japanese/JP
  await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/search?q=%E3%82%B5%E3%83%8E%E3%83%90%E3%82%A6%E3%82%A3%E3%83%83%E3%83%81"),
    makeEnv(),
    mockFetch,
  );
  assert.ok(seenUrls.some((u) => u.includes("l=japanese&cc=JP")));

  // Fullwidth CJK punctuation (e.g. "黑神话：悟空") is normalized to spaces for Steam storesearch
  await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/search?q=%E9%BB%91%E7%A5%9E%E8%AF%9D%EF%BC%9A%E6%82%9F%E7%A9%BA"),
    makeEnv(),
    mockFetch,
  );
  assert.ok(seenUrls.some((u) => u.includes(`term=${encodeURIComponent("黑神话 悟空")}&l=schinese&cc=US`)));
});

test("Bangumi 401 expired token retries anonymously without breaking lookups", async () => {
  let bgmCalls = 0;
  let sawAnonymousRetry = false;
  const mockFetch: FetchLike = async (input, init) => {
    const u = String(input);
    if (u.includes("storesearch")) return Response.json({ items: [] });
    if (u.includes("/search/autocomplete/")) return Response.json({ success: true, data: [] });
    if (u.includes("api.vndb.org")) return Response.json({ results: [] });
    if (u.includes("api.bgm.tv/v0/search/subjects")) {
      bgmCalls++;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Authorization) {
        return new Response("Unauthorized", { status: 401 });
      }
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as { filter?: Record<string, unknown> };
      assert.equal("nsfw" in (parsedBody.filter ?? {}), false);
      sawAnonymousRetry = true;
      return Response.json({
        data: [
          {
            id: 226254,
            name: "ランス10",
            name_cn: "兰斯10",
            images: { large: "https://lain.bgm.tv/pic/cover/l/rance10.jpg" },
          },
        ],
      });
    }
    return new Response(null, { status: 404 });
  };

  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?title=%E5%85%B0%E6%96%AF10"),
    makeEnv({ BANGUMI_TOKEN: "expired-token" }),
    mockFetch,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as ArtworkLookupResult;
  assert.equal(bgmCalls, 2);
  assert.equal(sawAnonymousRetry, true);
  assert.equal(body.matched, true);
  assert.equal(body.bangumiId, 226254);
});

test("ARTWORK_DISABLED kill switch returns 503 independently", async () => {
  const res = await handleArtworkWorkerRequest(
    new Request("https://artwork.amphora.build/v1/artwork/lookup?appId=1366540"),
    makeEnv({ ARTWORK_DISABLED: "true" }),
  );
  assert.equal(res.status, 503);
});

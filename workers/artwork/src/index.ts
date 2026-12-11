/**
 * Isolated thin Worker (`artwork.amphora.build`) for game artwork lookup & search.
 *
 * Security & blast-radius isolation:
 * - ZERO R2 bucket bindings, ZERO MERGE_TOKEN, ZERO access to signed engine channels.
 * - Holds only optional `STEAMGRIDDB_API_KEY` / `VNDB_TOKEN` secrets and `ARTWORK_DISABLED`.
 * - Never stores image bytes; caches only tiny JSON metadata via Cloudflare Edge Cache API
 *   and returns direct HTTPS URLs to upstream CDNs (Steam, SteamGridDB, VNDB, Bangumi).
 */
import {
  resolveByBangumiId,
  resolveBySgdbId,
  resolveBySteamAppId,
  resolveByTitle,
  resolveByVndbId,
  searchArtwork,
} from "./resolver.ts";
import { cleanGameTitle, isLikelyNonGame, normalizeForCompare, titleMatchScore } from "./title.ts";
import type {
  ArtworkEnv,
  ArtworkLookupResult,
  ArtworkSearchCandidate,
  ArtworkSearchResponse,
  ArtworkSource,
  FetchLike,
} from "./types.ts";

export { cleanGameTitle, isLikelyNonGame, normalizeForCompare, titleMatchScore };
export type {
  ArtworkEnv,
  ArtworkLookupResult,
  ArtworkSearchCandidate,
  ArtworkSearchResponse,
  ArtworkSource,
  FetchLike,
};

const ARTWORK_RATE_LIMIT_PER_HOUR = 120;
const APP_ID_RE = /^[1-9][0-9]{0,8}$/;
const VNDB_ID_RE = /^v[1-9][0-9]{0,7}$/;

async function checkArtworkRateLimit(request: Request): Promise<boolean> {
  if (typeof caches === "undefined" || !("default" in caches)) return true;
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  const hourBucket = Math.floor(Date.now() / 3_600_000);
  const key = new Request(`https://artwork-ratelimit.internal/${encodeURIComponent(ip)}/${hourBucket}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  const count = hit ? Number(await hit.text()) || 0 : 0;
  if (count >= ARTWORK_RATE_LIMIT_PER_HOUR) return false;
  await cache.put(key, new Response(String(count + 1), { headers: { "Cache-Control": "public, max-age=3600" } }));
  return true;
}

async function sha256Short(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function jsonRes(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...(extraHeaders ?? {}),
    },
  });
}

function isDisabled(env: ArtworkEnv): boolean {
  const v = env.ARTWORK_DISABLED?.trim().toLowerCase();
  return v === "true" || v === "1";
}

export async function handleArtworkWorkerRequest(
  request: Request,
  env: ArtworkEnv,
  fetchFn: FetchLike = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    return jsonRes({
      ok: true,
      service: "amphora-artwork",
      version: 1,
      disabled: isDisabled(env),
      sgdbConfigured: Boolean(env.STEAMGRIDDB_API_KEY?.trim()),
      vndbTokenConfigured: Boolean(env.VNDB_TOKEN?.trim()),
      bangumiTokenConfigured: Boolean(env.BANGUMI_TOKEN?.trim()),
      endpoints: {
        lookup: "/v1/artwork/lookup?appId=&sgdbId=&vndbId=&bgmId=&title=",
        search: "/v1/artwork/search?q=&limit=",
      },
    });
  }

  if (request.method !== "GET" || !url.pathname.startsWith("/v1/artwork/")) {
    return jsonRes({ error: "not found" }, 404);
  }

  if (isDisabled(env)) {
    return jsonRes({ error: "artwork lookup disabled" }, 503, { "Cache-Control": "no-store" });
  }

  const customSgdbKey = request.headers.get("X-SteamGridDB-Key")?.trim() || undefined;
  const sgdbKey = customSgdbKey ?? (env.STEAMGRIDDB_API_KEY?.trim() || undefined);
  const vndbToken = env.VNDB_TOKEN?.trim() || undefined;
  const bangumiToken = env.BANGUMI_TOKEN?.trim() || undefined;
  const useSharedCache = !customSgdbKey;
  const edgeCache = useSharedCache && typeof caches !== "undefined" && "default" in caches ? caches.default : null;
  const bypass = (request.headers.get("Cache-Control") ?? "").includes("no-cache");

  if (url.pathname === "/v1/artwork/lookup") {
    const appIdRaw = url.searchParams.get("appId")?.trim() ?? "";
    const sgdbIdRaw = url.searchParams.get("sgdbId")?.trim() ?? "";
    const vndbIdRaw = url.searchParams.get("vndbId")?.trim().toLowerCase() ?? "";
    const bgmIdRaw = url.searchParams.get("bgmId")?.trim() ?? "";
    const titleRaw = url.searchParams.get("title")?.trim() ?? "";
    const exeRaw = url.searchParams.get("exe")?.trim() ?? "";

    const appId = APP_ID_RE.test(appIdRaw) ? Number(appIdRaw) : undefined;
    const sgdbId = APP_ID_RE.test(sgdbIdRaw) ? Number(sgdbIdRaw) : undefined;
    const vndbId = VNDB_ID_RE.test(vndbIdRaw) ? vndbIdRaw : undefined;
    const bgmId = APP_ID_RE.test(bgmIdRaw) ? Number(bgmIdRaw) : undefined;

    if (!appId && !sgdbId && !vndbId && !bgmId && !titleRaw) {
      return jsonRes({ error: "appId, sgdbId, vndbId, bgmId, or title is required" }, 400);
    }

    if (!appId && !sgdbId && !vndbId && !bgmId && isLikelyNonGame(titleRaw, exeRaw)) {
      return jsonRes(
        { format: 1, matched: false } satisfies ArtworkLookupResult,
        200,
        { "Cache-Control": "public, max-age=86400, s-maxage=604800" },
      );
    }

    const cacheKeyId = appId
      ? `app-${appId}`
      : sgdbId
        ? `sgdb-${sgdbId}`
        : vndbId
          ? `vndb-${vndbId}`
          : bgmId
            ? `bgm-${bgmId}`
            : `q-${await sha256Short(normalizeForCompare(titleRaw))}`;
    const edgeReq = edgeCache ? new Request(`${url.origin}/v1/artwork/lookup?k=${cacheKeyId}`) : null;

    if (edgeCache && edgeReq && !bypass) {
      const edgeHit = await edgeCache.match(edgeReq);
      if (edgeHit) return edgeHit;
    }

    if (!(await checkArtworkRateLimit(request))) {
      return jsonRes({ error: "rate limit exceeded" }, 429, { "Cache-Control": "no-store" });
    }

    const resolved = appId
      ? { result: await resolveBySteamAppId(fetchFn, appId, sgdbKey, titleRaw || undefined), degraded: false }
      : sgdbId
        ? { result: await resolveBySgdbId(fetchFn, sgdbId, sgdbKey), degraded: false }
        : vndbId
          ? await resolveByVndbId(fetchFn, vndbId, sgdbKey, vndbToken)
          : bgmId
            ? { result: await resolveByBangumiId(fetchFn, bgmId, sgdbKey, bangumiToken), degraded: false }
            : await resolveByTitle(fetchFn, titleRaw, sgdbKey, vndbToken, bangumiToken);

    const shouldCache = useSharedCache && !resolved.degraded;
    const cacheControl = shouldCache
      ? resolved.result.matched
        ? "public, max-age=86400, s-maxage=604800"
        : "public, max-age=3600, s-maxage=86400"
      : "private, no-store";

    const res = jsonRes(resolved.result, 200, {
      "Cache-Control": cacheControl,
      "X-Artwork-Cache": "miss",
    });
    if (shouldCache && edgeCache && edgeReq) await edgeCache.put(edgeReq, res.clone());
    return res;
  }

  if (url.pathname === "/v1/artwork/search") {
    const cleaned = cleanGameTitle(url.searchParams.get("q")?.trim() ?? "");
    if (cleaned.length < 2 || cleaned.length > 120) {
      return jsonRes({ error: "q must be 2..120 characters" }, 400);
    }
    const limit = Math.max(1, Math.min(12, Number(url.searchParams.get("limit")) || 8));
    const sourceFilter = url.searchParams.get("source")?.trim().toLowerCase() ?? "";

    const keyHash = await sha256Short(`${normalizeForCompare(cleaned)}:${limit}:${sourceFilter || "all"}`);
    const edgeReq = edgeCache ? new Request(`${url.origin}/v1/artwork/search?k=${keyHash}`) : null;
    if (edgeCache && edgeReq && !bypass) {
      const hit = await edgeCache.match(edgeReq);
      if (hit) return hit;
    }

    if (!(await checkArtworkRateLimit(request))) {
      return jsonRes({ error: "rate limit exceeded" }, 429, { "Cache-Control": "no-store" });
    }

    const { payload, degradedEmpty } = await searchArtwork(
      fetchFn,
      cleaned,
      limit,
      sourceFilter,
      sgdbKey,
      vndbToken,
      bangumiToken,
    );
    const shouldCache = useSharedCache && !degradedEmpty;
    const res = jsonRes(payload, 200, {
      "Cache-Control": shouldCache ? "public, max-age=3600, s-maxage=86400" : "private, no-store",
    });
    if (shouldCache && edgeCache && edgeReq) await edgeCache.put(edgeReq, res.clone());
    return res;
  }

  return jsonRes({ error: "not found" }, 404);
}

export default {
  fetch(request: Request, env: ArtworkEnv): Promise<Response> {
    return handleArtworkWorkerRequest(request, env);
  },
};

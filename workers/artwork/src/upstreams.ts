import { isSafeHttpsUrl, normalizeForCompare, titleMatchScore } from "./title.ts";
import type { FetchLike } from "./types.ts";

export const STEAM_CDN = "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps";
const STEAM_SEARCH_API = "https://store.steampowered.com/api/storesearch/";
const SGDB_API = "https://www.steamgriddb.com/api/v2";
const VNDB_API = "https://api.vndb.org/kana/vn";
const BANGUMI_API = "https://api.bgm.tv/v0";
const WORKER_UA = "Amphora-Artwork/1.0 (+https://github.com/amphora-build/amphora-cache)";

const UPSTREAM_TIMEOUT_MS = 4500;
const VNDB_COOLDOWN_KEY = "https://artwork-cooldown.internal/vndb";
const BANGUMI_COOLDOWN_KEY = "https://artwork-cooldown.internal/bangumi";

async function fetchWithTimeout(
  fetchFn: FetchLike,
  input: string,
  init?: RequestInit,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(input, {
      ...init,
      signal: controller.signal,
      headers: {
        "User-Agent": WORKER_UA,
        ...(init?.headers ?? {}),
      },
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function headExists(fetchFn: FetchLike, url: string): Promise<boolean> {
  const res = await fetchWithTimeout(fetchFn, url, { method: "HEAD" }, 3000);
  return Boolean(res && res.ok);
}

async function isUpstreamCoolingDown(cooldownUrl: string): Promise<boolean> {
  if (typeof caches === "undefined" || !("default" in caches)) return false;
  const hit = await caches.default.match(new Request(cooldownUrl));
  return Boolean(hit);
}

async function markUpstreamCooldown(cooldownUrl: string, retryAfterHeader: string | null): Promise<void> {
  if (typeof caches === "undefined" || !("default" in caches)) return;
  const parsed = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const sec = Number.isFinite(parsed) ? Math.max(30, Math.min(300, Math.ceil(parsed))) : 60;
  await caches.default.put(
    new Request(cooldownUrl),
    new Response("1", { headers: { "Cache-Control": `public, max-age=${sec}` } }),
  );
}

// --- Steam ---

export interface SteamAssets {
  coverUrl?: string;
  heroUrl?: string;
  logoUrl?: string;
  capsuleUrl?: string;
}

export interface SteamSearchItem {
  id: number;
  name: string;
  tiny_image?: string;
}

export async function fetchSteamAssetsByAppId(fetchFn: FetchLike, appId: number): Promise<SteamAssets> {
  const base = `${STEAM_CDN}/${appId}`;
  const header = `${base}/header.jpg`;
  const hero = `${base}/library_hero.jpg`;
  const logo = `${base}/logo.png`;
  const capsule2x = `${base}/library_600x900_2x.jpg`;
  const [hasHeader, hasHero, hasLogo, hasCapsule] = await Promise.all([
    headExists(fetchFn, header),
    headExists(fetchFn, hero),
    headExists(fetchFn, logo),
    headExists(fetchFn, capsule2x),
  ]);
  return {
    ...(hasHeader ? { coverUrl: header } : {}),
    ...(hasHero ? { heroUrl: hero } : {}),
    ...(hasLogo ? { logoUrl: logo } : {}),
    ...(hasCapsule ? { capsuleUrl: capsule2x } : {}),
  };
}

const KANA_RE = /[\u3040-\u30ff]/;
const HANGUL_RE = /[\uac00-\ud7af]/;
const HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

export function steamLocaleForQuery(query: string): { l: string; cc: string } {
  if (KANA_RE.test(query)) return { l: "japanese", cc: "JP" };
  if (HANGUL_RE.test(query)) return { l: "koreana", cc: "KR" };
  // Use cc=US with l=schinese so localized CN titles are returned without CN storefront region locks.
  if (HAN_RE.test(query)) return { l: "schinese", cc: "US" };
  return { l: "english", cc: "US" };
}

export async function searchSteamStore(fetchFn: FetchLike, query: string): Promise<SteamSearchItem[]> {
  const { l, cc } = steamLocaleForQuery(query);
  // Steam storesearch inconsistently returns 0 items on CJK fullwidth punctuation (e.g. "黑神话：悟空").
  const searchTerm = query.replace(/[：；，。！？、·・—–~～／｜＊]+/g, " ").replace(/\s+/g, " ").trim() || query;
  const url = `${STEAM_SEARCH_API}?term=${encodeURIComponent(searchTerm)}&l=${l}&cc=${cc}`;
  const res = await fetchWithTimeout(fetchFn, url);
  if (!res || !res.ok) return [];
  try {
    const data = (await res.json()) as { items?: unknown };
    if (!Array.isArray(data.items)) return [];
    const out: SteamSearchItem[] = [];
    for (const item of data.items) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "number" &&
        typeof (item as { name?: unknown }).name === "string"
      ) {
        const it = item as { id: number; name: string; tiny_image?: unknown };
        out.push({
          id: it.id,
          name: it.name,
          ...(isSafeHttpsUrl(it.tiny_image) ? { tiny_image: it.tiny_image } : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

// --- SteamGridDB ---

export interface SgdbGame {
  id: number;
  name: string;
}

export interface SgdbAsset {
  url: string;
  width?: number;
  height?: number;
  score?: number;
  upvotes?: number;
  downvotes?: number;
  nsfw?: boolean;
  humor?: boolean;
  epilepsy?: boolean;
}

export async function sgdbGet<T>(fetchFn: FetchLike, apiKey: string, endpoint: string): Promise<T | null> {
  const res = await fetchWithTimeout(fetchFn, `${SGDB_API}${endpoint}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res || !res.ok) return null;
  try {
    const body = (await res.json()) as { success?: boolean; data?: T };
    if (!body.success || body.data === undefined) return null;
    return body.data;
  } catch {
    return null;
  }
}

export function pickBestSgdbAsset(items: SgdbAsset[] | null, preferLandscape = false): string | undefined {
  if (!items || items.length === 0) return undefined;
  const safe = items.filter((a) => isSafeHttpsUrl(a.url) && a.humor !== true && a.epilepsy !== true);
  if (safe.length === 0) return undefined;
  const pool = preferLandscape
    ? (() => {
        const wide = safe.filter((a) => (a.width ?? 0) > (a.height ?? 0));
        return wide.length > 0 ? wide : safe;
      })()
    : safe;
  const scored = [...pool].sort((a, b) => {
    const sa = (a.upvotes ?? a.score ?? 0) - (a.downvotes ?? 0);
    const sb = (b.upvotes ?? b.score ?? 0) - (b.downvotes ?? 0);
    return sb - sa;
  });
  return scored[0]?.url;
}

export async function sgdbFetchAssetsForGame(
  fetchFn: FetchLike,
  apiKey: string,
  sgdbId: number,
  needCover: boolean,
  needHero: boolean,
  needLogo: boolean,
): Promise<{ coverUrl?: string; heroUrl?: string; logoUrl?: string; capsuleUrl?: string }> {
  const filter = "humor=false&epilepsy=false";
  const [wideGrids, tallGrids, heroes, logos] = await Promise.all([
    needCover
      ? sgdbGet<SgdbAsset[]>(
          fetchFn,
          apiKey,
          `/grids/game/${sgdbId}?dimensions=920x430,460x215&mimes=image/jpeg,image/png,image/webp&${filter}`,
        )
      : Promise.resolve(null),
    needCover
      ? sgdbGet<SgdbAsset[]>(
          fetchFn,
          apiKey,
          `/grids/game/${sgdbId}?dimensions=600x900&mimes=image/jpeg,image/png,image/webp&${filter}`,
        )
      : Promise.resolve(null),
    needHero
      ? sgdbGet<SgdbAsset[]>(
          fetchFn,
          apiKey,
          `/heroes/game/${sgdbId}?mimes=image/jpeg,image/png,image/webp&${filter}`,
        )
      : Promise.resolve(null),
    needLogo
      ? sgdbGet<SgdbAsset[]>(fetchFn, apiKey, `/logos/game/${sgdbId}?mimes=image/png,image/webp&${filter}`)
      : Promise.resolve(null),
  ]);

  let coverUrl = pickBestSgdbAsset(wideGrids, true);
  if (needCover && !coverUrl) {
    const anyGrids = await sgdbGet<SgdbAsset[]>(fetchFn, apiKey, `/grids/game/${sgdbId}?${filter}`);
    coverUrl = pickBestSgdbAsset(anyGrids, true);
  }
  const capsuleUrl = pickBestSgdbAsset(tallGrids, false);
  const heroUrl = pickBestSgdbAsset(heroes, true);
  const logoUrl = pickBestSgdbAsset(logos, false);
  return {
    ...(coverUrl ? { coverUrl } : {}),
    ...(heroUrl ? { heroUrl } : {}),
    ...(logoUrl ? { logoUrl } : {}),
    ...(capsuleUrl ? { capsuleUrl } : {}),
  };
}

export async function enrichFromSgdbByTitles(
  fetchFn: FetchLike,
  sgdbKey: string | undefined,
  titles: string[],
  base: { coverUrl?: string; heroUrl?: string },
): Promise<{ coverUrl?: string; heroUrl?: string; logoUrl?: string; sgdbId?: number; usedSgdb: boolean }> {
  let coverUrl = base.coverUrl;
  let heroUrl = base.heroUrl;
  let logoUrl: string | undefined;
  let sgdbId: number | undefined;
  let usedSgdb = false;

  if (!sgdbKey) return { coverUrl, heroUrl, logoUrl, sgdbId, usedSgdb };

  for (const title of titles) {
    const sgdbMatches = await sgdbGet<SgdbGame[]>(
      fetchFn,
      sgdbKey,
      `/search/autocomplete/${encodeURIComponent(title)}`,
    );
    const best = (sgdbMatches ?? [])
      .map((g) => ({ g, score: titleMatchScore(title, g.name) }))
      .sort((a, b) => b.score - a.score)[0];
    if (best && best.score >= 0.8) {
      sgdbId = best.g.id;
      const fill = await sgdbFetchAssetsForGame(fetchFn, sgdbKey, best.g.id, true, true, true);
      if (fill.coverUrl) {
        coverUrl = fill.coverUrl;
        usedSgdb = true;
      }
      if (fill.heroUrl) {
        heroUrl = fill.heroUrl;
        usedSgdb = true;
      }
      if (fill.logoUrl) {
        logoUrl = fill.logoUrl;
        usedSgdb = true;
      }
      break;
    }
  }
  return { coverUrl, heroUrl, logoUrl, sgdbId, usedSgdb };
}

// --- VNDB ---

export interface VndbImage {
  url?: string;
  dims?: [number, number];
}

export interface VndbItem {
  id: string;
  title: string;
  alttitle?: string | null;
  aliases?: string[];
  titles?: Array<{ title?: string; lang?: string; main?: boolean }>;
  image?: VndbImage | null;
  screenshots?: VndbImage[];
}

export interface VndbQueryResult {
  items: VndbItem[];
  rateLimited: boolean;
}

function isValidVndbImage(img: VndbImage | null | undefined): img is VndbImage & { url: string } {
  return Boolean(img && isSafeHttpsUrl(img.url));
}

export function vndbAllTitles(item: VndbItem): string[] {
  const out = [item.title];
  if (item.alttitle) out.push(item.alttitle);
  if (Array.isArray(item.aliases)) {
    for (const a of item.aliases) {
      if (typeof a === "string" && a.trim()) out.push(a.trim());
    }
  }
  if (Array.isArray(item.titles)) {
    for (const t of item.titles) {
      if (t.title) out.push(t.title);
    }
  }
  return out;
}

export function vndbSgdbLookupTitles(item: VndbItem): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (t?: string | null) => {
    const trimmed = t?.trim();
    if (!trimmed) return;
    const key = normalizeForCompare(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  push(item.title);
  if (Array.isArray(item.titles)) {
    for (const t of item.titles) {
      if (t.lang === "en") push(t.title);
    }
  }
  return out.slice(0, 3);
}

export function vndbExtractAssets(item: VndbItem): { coverUrl?: string; heroUrl?: string } {
  const cover = isValidVndbImage(item.image) ? item.image.url : undefined;
  const shots = (item.screenshots ?? []).filter(isValidVndbImage);
  const wideShot =
    shots.find((s) => (s.dims?.[0] ?? 0) > (s.dims?.[1] ?? 0) && (s.dims?.[0] ?? 0) >= 640)?.url ??
    shots[0]?.url;
  return {
    ...(cover || wideShot ? { coverUrl: cover ?? wideShot } : {}),
    ...(wideShot || cover ? { heroUrl: wideShot ?? cover } : {}),
  };
}

export async function queryVndb(
  fetchFn: FetchLike,
  filters: unknown[],
  results = 6,
  options?: { includeScreenshots?: boolean; token?: string },
): Promise<VndbQueryResult> {
  if (await isUpstreamCoolingDown(VNDB_COOLDOWN_KEY)) {
    return { items: [], rateLimited: true };
  }
  const fields =
    options?.includeScreenshots === false
      ? "id, title, alttitle, aliases, image{url, dims}"
      : "id, title, alttitle, aliases, titles{title, lang, main}, image{url, dims}, screenshots{url, dims}";
  const isSearchFilter = Array.isArray(filters) && filters[0] === "search";
  const bodyPayload: Record<string, unknown> = { filters, fields, results };
  if (isSearchFilter) bodyPayload.sort = "searchrank";
  const send = (useToken?: string) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (useToken) headers.Authorization = `Token ${useToken}`;
    return fetchWithTimeout(fetchFn, VNDB_API, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyPayload),
    });
  };
  let res = await send(options?.token);
  if (options?.token && res && (res.status === 401 || res.status === 403)) {
    res = await send(undefined);
  }
  if (!res) return { items: [], rateLimited: false };
  if (res.status === 429) {
    await markUpstreamCooldown(VNDB_COOLDOWN_KEY, res.headers.get("Retry-After"));
    return { items: [], rateLimited: true };
  }
  if (!res.ok) return { items: [], rateLimited: false };
  try {
    const data = (await res.json()) as { results?: VndbItem[] };
    return { items: Array.isArray(data.results) ? data.results : [], rateLimited: false };
  } catch {
    return { items: [], rateLimited: false };
  }
}

// --- Bangumi ---

export interface BangumiSubject {
  id: number;
  name: string;
  name_cn?: string;
  image?: string;
  images?: { large?: string; common?: string; medium?: string };
}

export interface BangumiQueryResult {
  items: BangumiSubject[];
  rateLimited: boolean;
}

export function bangumiCoverUrl(item: BangumiSubject): string | undefined {
  const candidates = [item.images?.large, item.image, item.images?.common, item.images?.medium];
  return candidates.find(isSafeHttpsUrl);
}

export function bangumiAllTitles(item: BangumiSubject): string[] {
  const out = [item.name];
  if (item.name_cn?.trim()) out.push(item.name_cn.trim());
  return out;
}

export async function queryBangumiGames(
  fetchFn: FetchLike,
  keyword: string,
  limit = 5,
  token?: string,
): Promise<BangumiQueryResult> {
  if (await isUpstreamCoolingDown(BANGUMI_COOLDOWN_KEY)) {
    return { items: [], rateLimited: true };
  }
  const send = (useToken?: string) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (useToken) headers.Authorization = `Bearer ${useToken}`;
    const filter: Record<string, unknown> = { type: [4] };
    if (useToken) filter.nsfw = null;
    return fetchWithTimeout(fetchFn, `${BANGUMI_API}/search/subjects?limit=${limit}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ keyword, filter }),
    });
  };
  let res = await send(token);
  if (token && res && (res.status === 401 || res.status === 403)) {
    res = await send(undefined);
  }
  if (!res) return { items: [], rateLimited: false };
  if (res.status === 429) {
    await markUpstreamCooldown(BANGUMI_COOLDOWN_KEY, res.headers.get("Retry-After"));
    return { items: [], rateLimited: true };
  }
  if (!res.ok) return { items: [], rateLimited: false };
  try {
    const body = (await res.json()) as { data?: BangumiSubject[] };
    return { items: Array.isArray(body.data) ? body.data : [], rateLimited: false };
  } catch {
    return { items: [], rateLimited: false };
  }
}

export async function fetchBangumiSubjectById(
  fetchFn: FetchLike,
  id: number,
  token?: string,
): Promise<BangumiSubject | null> {
  if (await isUpstreamCoolingDown(BANGUMI_COOLDOWN_KEY)) return null;
  const send = (useToken?: string) =>
    fetchWithTimeout(
      fetchFn,
      `${BANGUMI_API}/subjects/${id}`,
      useToken ? { headers: { Authorization: `Bearer ${useToken}` } } : undefined,
    );
  let res = await send(token);
  if (token && res && (res.status === 401 || res.status === 403)) {
    res = await send(undefined);
  }
  if (!res) return null;
  if (res.status === 429) {
    await markUpstreamCooldown(BANGUMI_COOLDOWN_KEY, res.headers.get("Retry-After"));
    return null;
  }
  if (!res.ok) return null;
  try {
    const data = (await res.json()) as BangumiSubject;
    return typeof data?.id === "number" && typeof data?.name === "string" ? data : null;
  } catch {
    return null;
  }
}

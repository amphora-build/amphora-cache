/**
 * Isolated thin Worker (`artwork.amphora.build`) for game artwork lookup & search.
 *
 * Security & blast-radius isolation:
 * - ZERO R2 bucket bindings, ZERO MERGE_TOKEN, ZERO access to signed engine channels.
 * - Only holds optional `STEAMGRIDDB_API_KEY` secret and an independent `ARTWORK_DISABLED` switch.
 * - Never stores image bytes; caches only tiny JSON metadata via Cloudflare Edge Cache API
 *   and returns direct HTTPS URLs to upstream CDNs (Steam, SteamGridDB, VNDB).
 */
export interface ArtworkEnv {
  STEAMGRIDDB_API_KEY?: string;
  VNDB_TOKEN?: string;
  ARTWORK_DISABLED?: string;
}

export type ArtworkSource = "steam" | "steamgriddb" | "vndb" | "mixed";

export interface ArtworkLookupResult {
  format: 1;
  matched: boolean;
  source?: ArtworkSource;
  confidence?: "exact" | "high";
  title?: string;
  steamAppId?: number;
  sgdbId?: number;
  vndbId?: string;
  coverUrl?: string;
  heroUrl?: string;
  logoUrl?: string;
  capsuleUrl?: string;
  cachedAt?: string;
}

export interface ArtworkSearchCandidate {
  id: string;
  source: "steam" | "steamgriddb" | "vndb";
  title: string;
  subtitle?: string;
  steamAppId?: number;
  sgdbId?: number;
  vndbId?: string;
  coverUrl?: string;
  heroUrl?: string;
  logoUrl?: string;
}

export interface ArtworkSearchResponse {
  format: 1;
  query: string;
  results: ArtworkSearchCandidate[];
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const STEAM_CDN = "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps";
const STEAM_SEARCH_API = "https://store.steampowered.com/api/storesearch/";
const SGDB_API = "https://www.steamgriddb.com/api/v2";
const VNDB_API = "https://api.vndb.org/kana/vn";
const WORKER_UA = "Amphora-Artwork/1.0 (+https://github.com/amphora-build/amphora-cache)";

const UPSTREAM_TIMEOUT_MS = 4500;
const ARTWORK_RATE_LIMIT_PER_HOUR = 120;

const APP_ID_RE = /^[1-9][0-9]{0,8}$/;
const VNDB_ID_RE = /^v[1-9][0-9]{0,7}$/;
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

const NON_GAME_EXACT = new Set([
  "hello",
  "hello32",
  "hello64",
  "setup",
  "install",
  "installer",
  "uninstall",
  "unins000",
  "launcher",
  "updater",
  "patcher",
  "crashhandler",
  "crashreporter",
  "winecfg",
  "regedit",
  "notepad",
  "cmd",
  "explorer",
  "taskmgr",
  "control",
  "iexplore",
  "wordpad",
  "winemine",
  "wineconsole",
  "p0test",
  "cowtest",
  "fsyncstress",
  "fonttest",
  "winver",
  "dxdiag",
  "vcredist",
  "redist",
  "directx",
  "benchmark",
  "test",
  "demo",
]);

const NON_GAME_PREFIXES = [
  "aio graphics test",
  "audiotest",
  "inputtest",
  "vktest",
  "d3dtest",
  "presentwait",
  "mediatest",
  "tlstest",
  "dnstest",
  "crashtest",
  "unins",
  "vcredist",
];

function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.startsWith("https://")) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname.length > 0;
  } catch {
    return false;
  }
}

export function cleanGameTitle(raw: string): string {
  let s = raw.trim();
  if (!s) return "";
  s = s.replace(/\.(exe|bat|cmd|lnk|msi)$/i, "");
  s = s.replace(/\[[^\]]{1,40}\]/g, " ");
  s = s.replace(/\((?:gog|steam|repack|portable|build\s*[\d.]+|v?[\d.]+|x64|x86|win\d+|64-?bit|32-?bit)\)/gi, " ");
  s = s.replace(/[_]+/g, " ");
  s = s.replace(/[-.\s]+(?:win)?(?:64|32)(?:-?bit)?$/i, "");
  s = s.replace(/[-.\s]+(?:x64|x86|amd64|arm64)$/i, "");
  s = s.replace(/[-.\s]+v?\d+(?:\.\d+){1,3}[a-z]?$/i, "");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

export function normalizeForCompare(raw: string): string {
  return cleanGameTitle(raw)
    .toLowerCase()
    .replace(/['’`´]/g, "")
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isLikelyNonGame(title: string, exe?: string): boolean {
  const norm = normalizeForCompare(title);
  if (norm.length < 2) return true;
  const compact = norm.replace(/\s+/g, "");
  if (NON_GAME_EXACT.has(compact) || NON_GAME_EXACT.has(norm)) return true;
  if (NON_GAME_PREFIXES.some((p) => norm.startsWith(p) || compact.startsWith(p.replace(/\s+/g, "")))) return true;
  if (/^[a-z]{1,4}\d{2,4}$/.test(compact)) return true;
  if (exe) {
    const exeNorm = normalizeForCompare(exe);
    const exeCompact = exeNorm.replace(/\s+/g, "");
    if (NON_GAME_EXACT.has(exeCompact) || NON_GAME_PREFIXES.some((p) => exeNorm.startsWith(p))) return true;
  }
  return false;
}

export function titleMatchScore(query: string, candidate: string): number {
  const q = normalizeForCompare(query);
  const c = normalizeForCompare(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1.0;

  const qCompact = q.replace(/\s+/g, "");
  const cCompact = c.replace(/\s+/g, "");
  if (qCompact === cCompact) return 0.98;

  if (qCompact.length >= 3 && cCompact.length >= 3) {
    if (cCompact.includes(qCompact) || qCompact.includes(cCompact)) {
      const ratio = Math.min(qCompact.length, cCompact.length) / Math.max(qCompact.length, cCompact.length);
      if (ratio >= 0.6) return 0.72 + ratio * 0.23;
    }
  }

  const qTokens = new Set(q.split(" ").filter((t) => t.length > 0));
  const cTokens = new Set(c.split(" ").filter((t) => t.length > 0));
  if (qTokens.size === 0 || cTokens.size === 0) return 0;
  let inter = 0;
  for (const t of qTokens) {
    if (cTokens.has(t)) inter++;
  }
  const union = qTokens.size + cTokens.size - inter;
  return union > 0 ? inter / union : 0;
}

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

interface SteamAssets {
  coverUrl?: string;
  heroUrl?: string;
  logoUrl?: string;
  capsuleUrl?: string;
}

async function fetchSteamAssetsByAppId(fetchFn: FetchLike, appId: number): Promise<SteamAssets> {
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

interface SteamSearchItem {
  id: number;
  name: string;
  tiny_image?: string;
}

async function searchSteamStore(fetchFn: FetchLike, query: string): Promise<SteamSearchItem[]> {
  const url = `${STEAM_SEARCH_API}?term=${encodeURIComponent(query)}&l=english&cc=US`;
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

interface SgdbGame {
  id: number;
  name: string;
}

interface SgdbAsset {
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

async function sgdbGet<T>(fetchFn: FetchLike, apiKey: string, endpoint: string): Promise<T | null> {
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

function pickBestSgdbAsset(items: SgdbAsset[] | null, preferLandscape = false): string | undefined {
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

async function sgdbFetchAssetsForGame(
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

interface VndbImage {
  url?: string;
  dims?: [number, number];
  sexual?: number;
  violence?: number;
}

interface VndbItem {
  id: string;
  title: string;
  alttitle?: string | null;
  titles?: Array<{ title?: string; lang?: string; main?: boolean }>;
  image?: VndbImage | null;
  screenshots?: VndbImage[];
}

function isValidVndbImage(img: VndbImage | null | undefined): img is VndbImage & { url: string } {
  return Boolean(img && isSafeHttpsUrl(img.url));
}

function vndbAllTitles(item: VndbItem): string[] {
  const out = [item.title];
  if (item.alttitle) out.push(item.alttitle);
  if (Array.isArray(item.titles)) {
    for (const t of item.titles) {
      if (t.title) out.push(t.title);
    }
  }
  return out;
}

function vndbExtractAssets(item: VndbItem): { coverUrl?: string; heroUrl?: string } {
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

const VNDB_COOLDOWN_KEY = "https://artwork-cooldown.internal/vndb";

async function isVndbCoolingDown(): Promise<boolean> {
  if (typeof caches === "undefined" || !("default" in caches)) return false;
  const hit = await caches.default.match(new Request(VNDB_COOLDOWN_KEY));
  return Boolean(hit);
}

async function markVndbCooldown(retryAfterHeader: string | null): Promise<void> {
  if (typeof caches === "undefined" || !("default" in caches)) return;
  const parsed = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const sec = Number.isFinite(parsed) ? Math.max(30, Math.min(300, Math.ceil(parsed))) : 60;
  await caches.default.put(
    new Request(VNDB_COOLDOWN_KEY),
    new Response("1", { headers: { "Cache-Control": `public, max-age=${sec}` } }),
  );
}

interface VndbQueryResult {
  items: VndbItem[];
  rateLimited: boolean;
}

async function queryVndb(
  fetchFn: FetchLike,
  filters: unknown[],
  results = 6,
  options?: { includeScreenshots?: boolean; token?: string },
): Promise<VndbQueryResult> {
  if (await isVndbCoolingDown()) {
    return { items: [], rateLimited: true };
  }
  const fields =
    options?.includeScreenshots === false
      ? "id, title, alttitle, image{url, dims}"
      : "id, title, alttitle, titles{title, lang, main}, image{url, dims}, screenshots{url, dims}";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options?.token) headers.Authorization = `Token ${options.token}`;
  const res = await fetchWithTimeout(fetchFn, VNDB_API, {
    method: "POST",
    headers,
    body: JSON.stringify({
      filters,
      fields,
      results,
    }),
  });
  if (!res) return { items: [], rateLimited: false };
  if (res.status === 429) {
    await markVndbCooldown(res.headers.get("Retry-After"));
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

async function resolveBySteamAppId(
  fetchFn: FetchLike,
  appId: number,
  sgdbKey: string | undefined,
  knownTitle?: string,
): Promise<ArtworkLookupResult> {
  const steam = await fetchSteamAssetsByAppId(fetchFn, appId);
  let coverUrl = steam.coverUrl;
  let heroUrl = steam.heroUrl;
  let logoUrl = steam.logoUrl;
  let capsuleUrl = steam.capsuleUrl;
  let sgdbId: number | undefined;
  let title = knownTitle;
  let usedSgdb = false;

  if (sgdbKey && (!coverUrl || !heroUrl || !logoUrl)) {
    const sgdbGame = await sgdbGet<SgdbGame>(fetchFn, sgdbKey, `/games/steam/${appId}`);
    if (sgdbGame) {
      sgdbId = sgdbGame.id;
      if (!title) title = sgdbGame.name;
      const fill = await sgdbFetchAssetsForGame(fetchFn, sgdbKey, sgdbGame.id, !coverUrl, !heroUrl, !logoUrl);
      if (fill.coverUrl && !coverUrl) {
        coverUrl = fill.coverUrl;
        usedSgdb = true;
      }
      if (fill.heroUrl && !heroUrl) {
        heroUrl = fill.heroUrl;
        usedSgdb = true;
      }
      if (fill.logoUrl && !logoUrl) {
        logoUrl = fill.logoUrl;
        usedSgdb = true;
      }
      if (fill.capsuleUrl && !capsuleUrl) {
        capsuleUrl = fill.capsuleUrl;
      }
    }
  }

  const matched = Boolean(coverUrl || heroUrl || logoUrl);
  const usedSteam = Boolean(steam.coverUrl || steam.heroUrl || steam.logoUrl);
  const source: ArtworkSource = usedSteam && usedSgdb ? "mixed" : usedSgdb ? "steamgriddb" : "steam";
  return {
    format: 1,
    matched,
    ...(matched ? { source, confidence: "exact" as const } : {}),
    ...(title ? { title } : {}),
    steamAppId: appId,
    ...(sgdbId ? { sgdbId } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(heroUrl ? { heroUrl } : {}),
    ...(logoUrl ? { logoUrl } : {}),
    ...(capsuleUrl ? { capsuleUrl } : {}),
    cachedAt: new Date().toISOString(),
  };
}

async function resolveBySgdbId(
  fetchFn: FetchLike,
  sgdbId: number,
  sgdbKey: string | undefined,
): Promise<ArtworkLookupResult> {
  if (!sgdbKey) return { format: 1, matched: false, cachedAt: new Date().toISOString() };
  const [game, assets] = await Promise.all([
    sgdbGet<SgdbGame>(fetchFn, sgdbKey, `/games/id/${sgdbId}`),
    sgdbFetchAssetsForGame(fetchFn, sgdbKey, sgdbId, true, true, true),
  ]);
  const matched = Boolean(assets.coverUrl || assets.heroUrl || assets.logoUrl);
  return {
    format: 1,
    matched,
    ...(matched ? { source: "steamgriddb" as const, confidence: "exact" as const } : {}),
    ...(game?.name ? { title: game.name } : {}),
    sgdbId,
    ...assets,
    cachedAt: new Date().toISOString(),
  };
}

async function resolveByVndbId(
  fetchFn: FetchLike,
  vndbId: string,
  sgdbKey: string | undefined,
  vndbToken: string | undefined,
): Promise<{ result: ArtworkLookupResult; degraded: boolean }> {
  const vndbRes = await queryVndb(fetchFn, ["id", "=", vndbId], 1, { token: vndbToken });
  const vn = vndbRes.items[0];
  if (!vn) {
    return {
      result: { format: 1, matched: false, cachedAt: new Date().toISOString() },
      degraded: vndbRes.rateLimited,
    };
  }
  const vnAssets = vndbExtractAssets(vn);
  let coverUrl = vnAssets.coverUrl;
  let heroUrl = vnAssets.heroUrl;
  let logoUrl: string | undefined;
  let sgdbId: number | undefined;
  let usedSgdb = false;

  if (sgdbKey) {
    const sgdbMatches = await sgdbGet<SgdbGame[]>(fetchFn, sgdbKey, `/search/autocomplete/${encodeURIComponent(vn.title)}`);
    const best = (sgdbMatches ?? [])
      .map((g) => ({ g, score: titleMatchScore(vn.title, g.name) }))
      .sort((a, b) => b.score - a.score)[0];
    if (best && best.score >= 0.8) {
      sgdbId = best.g.id;
      const sgdbAssets = await sgdbFetchAssetsForGame(fetchFn, sgdbKey, best.g.id, true, true, true);
      if (sgdbAssets.coverUrl) {
        coverUrl = sgdbAssets.coverUrl;
        usedSgdb = true;
      }
      if (sgdbAssets.heroUrl) {
        heroUrl = sgdbAssets.heroUrl;
        usedSgdb = true;
      }
      if (sgdbAssets.logoUrl) {
        logoUrl = sgdbAssets.logoUrl;
        usedSgdb = true;
      }
    }
  }

  const matched = Boolean(coverUrl || heroUrl || logoUrl);
  const usedVndb = Boolean(vnAssets.coverUrl || vnAssets.heroUrl);
  const source: ArtworkSource = usedVndb && usedSgdb ? "mixed" : usedSgdb ? "steamgriddb" : "vndb";
  return {
    result: {
      format: 1,
      matched,
      ...(matched ? { source, confidence: "exact" as const } : {}),
      title: vn.title,
      vndbId: vn.id,
      ...(sgdbId ? { sgdbId } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(heroUrl ? { heroUrl } : {}),
      ...(logoUrl ? { logoUrl } : {}),
      cachedAt: new Date().toISOString(),
    },
    degraded: false,
  };
}

function scoreVndbCandidates(cleaned: string, items: VndbItem[]) {
  return items
    .map((item) => ({
      item,
      score: Math.max(...vndbAllTitles(item).map((t) => titleMatchScore(cleaned, t))),
    }))
    .sort((a, b) => b.score - a.score)[0];
}

async function resolveByTitle(
  fetchFn: FetchLike,
  rawTitle: string,
  sgdbKey: string | undefined,
  vndbToken: string | undefined,
): Promise<{ result: ArtworkLookupResult; degraded: boolean }> {
  const cleaned = cleanGameTitle(rawTitle);
  if (!cleaned) {
    return { result: { format: 1, matched: false, cachedAt: new Date().toISOString() }, degraded: false };
  }

  const hasCjk = CJK_RE.test(cleaned);
  // Only query VNDB eagerly on CJK titles; Latin titles hit Steam + SGDB first and
  // only fall back to VNDB if both miss, preserving VNDB's 200 req/5min & 1s/min SQL quota.
  const [steamItems, sgdbItems, eagerVndb] = await Promise.all([
    searchSteamStore(fetchFn, cleaned),
    sgdbKey
      ? sgdbGet<SgdbGame[]>(fetchFn, sgdbKey, `/search/autocomplete/${encodeURIComponent(cleaned)}`)
      : Promise.resolve(null),
    hasCjk
      ? queryVndb(fetchFn, ["search", "=", cleaned], 5, { token: vndbToken })
      : Promise.resolve<VndbQueryResult | null>(null),
  ]);

  const bestSteam = steamItems
    .map((item) => ({ item, score: titleMatchScore(cleaned, item.name) }))
    .sort((a, b) => b.score - a.score)[0];

  const bestSgdb = (sgdbItems ?? [])
    .map((item) => ({ item, score: titleMatchScore(cleaned, item.name) }))
    .sort((a, b) => b.score - a.score)[0];

  let vndbRes = eagerVndb;
  let bestVndb = vndbRes ? scoreVndbCandidates(cleaned, vndbRes.items) : undefined;

  if (bestSteam && bestSteam.score >= 0.78 && (!hasCjk || !bestVndb || bestSteam.score >= bestVndb.score)) {
    const res = await resolveBySteamAppId(fetchFn, bestSteam.item.id, sgdbKey, bestSteam.item.name);
    if (res.matched) {
      return { result: { ...res, confidence: bestSteam.score >= 0.96 ? "exact" : "high" }, degraded: false };
    }
  }

  if (bestSgdb && bestSgdb.score >= 0.78 && sgdbKey && (!hasCjk || !bestVndb || bestSgdb.score >= bestVndb.score)) {
    const res = await resolveBySgdbId(fetchFn, bestSgdb.item.id, sgdbKey);
    if (res.matched) {
      return { result: { ...res, confidence: bestSgdb.score >= 0.96 ? "exact" : "high" }, degraded: false };
    }
  }

  if (!vndbRes) {
    vndbRes = await queryVndb(fetchFn, ["search", "=", cleaned], 5, { token: vndbToken });
    bestVndb = scoreVndbCandidates(cleaned, vndbRes.items);
  }

  if (bestVndb && bestVndb.score >= 0.75) {
    const vn = bestVndb.item;
    const vnAssets = vndbExtractAssets(vn);
    let coverUrl = vnAssets.coverUrl;
    let heroUrl = vnAssets.heroUrl;
    let logoUrl: string | undefined;
    let sgdbId: number | undefined;
    let usedSgdb = false;

    if (sgdbKey) {
      const sgdbForVn = await sgdbGet<SgdbGame[]>(
        fetchFn,
        sgdbKey,
        `/search/autocomplete/${encodeURIComponent(vn.title)}`,
      );
      const match = (sgdbForVn ?? [])
        .map((g) => ({ g, score: titleMatchScore(vn.title, g.name) }))
        .sort((a, b) => b.score - a.score)[0];
      if (match && match.score >= 0.8) {
        sgdbId = match.g.id;
        const fill = await sgdbFetchAssetsForGame(fetchFn, sgdbKey, match.g.id, true, true, true);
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
      }
    }

    const matched = Boolean(coverUrl || heroUrl || logoUrl);
    if (matched) {
      return {
        result: {
          format: 1,
          matched: true,
          source: usedSgdb && (vnAssets.coverUrl || vnAssets.heroUrl) ? "mixed" : usedSgdb ? "steamgriddb" : "vndb",
          confidence: bestVndb.score >= 0.96 ? "exact" : "high",
          title: vn.title,
          vndbId: vn.id,
          ...(sgdbId ? { sgdbId } : {}),
          ...(coverUrl ? { coverUrl } : {}),
          ...(heroUrl ? { heroUrl } : {}),
          ...(logoUrl ? { logoUrl } : {}),
          cachedAt: new Date().toISOString(),
        },
        degraded: false,
      };
    }
  }

  return {
    result: { format: 1, matched: false, cachedAt: new Date().toISOString() },
    degraded: vndbRes.rateLimited,
  };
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
      endpoints: {
        lookup: "/v1/artwork/lookup?appId=&sgdbId=&vndbId=&title=",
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
  const useSharedCache = !customSgdbKey;

  if (url.pathname === "/v1/artwork/lookup") {
    const appIdRaw = url.searchParams.get("appId")?.trim() ?? "";
    const sgdbIdRaw = url.searchParams.get("sgdbId")?.trim() ?? "";
    const vndbIdRaw = url.searchParams.get("vndbId")?.trim().toLowerCase() ?? "";
    const titleRaw = url.searchParams.get("title")?.trim() ?? "";
    const exeRaw = url.searchParams.get("exe")?.trim() ?? "";

    const appId = APP_ID_RE.test(appIdRaw) ? Number(appIdRaw) : undefined;
    const sgdbId = APP_ID_RE.test(sgdbIdRaw) ? Number(sgdbIdRaw) : undefined;
    const vndbId = VNDB_ID_RE.test(vndbIdRaw) ? vndbIdRaw : undefined;

    if (!appId && !sgdbId && !vndbId && !titleRaw) {
      return jsonRes({ error: "appId, sgdbId, vndbId, or title is required" }, 400);
    }

    if (!appId && !sgdbId && !vndbId && isLikelyNonGame(titleRaw, exeRaw)) {
      return jsonRes(
        { format: 1, matched: false } satisfies ArtworkLookupResult,
        200,
        { "Cache-Control": "public, max-age=86400, s-maxage=604800" },
      );
    }

    const normalizedTitle = normalizeForCompare(titleRaw);
    const cacheKeyId = appId
      ? `app-${appId}`
      : sgdbId
        ? `sgdb-${sgdbId}`
        : vndbId
          ? `vndb-${vndbId}`
          : `q-${await sha256Short(normalizedTitle)}`;

    const edgeCache = useSharedCache && typeof caches !== "undefined" && "default" in caches ? caches.default : null;
    const edgeReq = edgeCache ? new Request(`${url.origin}/v1/artwork/lookup?k=${cacheKeyId}`) : null;
    const bypass = (request.headers.get("Cache-Control") ?? "").includes("no-cache");

    if (edgeCache && edgeReq && !bypass) {
      const edgeHit = await edgeCache.match(edgeReq);
      if (edgeHit) return edgeHit;
    }

    const allowed = await checkArtworkRateLimit(request);
    if (!allowed) {
      return jsonRes({ error: "rate limit exceeded" }, 429, { "Cache-Control": "no-store" });
    }

    const resolved = appId
      ? { result: await resolveBySteamAppId(fetchFn, appId, sgdbKey, titleRaw || undefined), degraded: false }
      : sgdbId
        ? { result: await resolveBySgdbId(fetchFn, sgdbId, sgdbKey), degraded: false }
        : vndbId
          ? await resolveByVndbId(fetchFn, vndbId, sgdbKey, vndbToken)
          : await resolveByTitle(fetchFn, titleRaw, sgdbKey, vndbToken);

    const { result, degraded } = resolved;
    const shouldCache = useSharedCache && !degraded;
    const cacheControl = shouldCache
      ? result.matched
        ? "public, max-age=86400, s-maxage=604800"
        : "public, max-age=3600, s-maxage=86400"
      : "private, no-store";

    const res = jsonRes(result, 200, {
      "Cache-Control": cacheControl,
      "X-Artwork-Cache": "miss",
    });
    if (shouldCache && edgeCache && edgeReq) await edgeCache.put(edgeReq, res.clone());
    return res;
  }

  if (url.pathname === "/v1/artwork/search") {
    const qRaw = url.searchParams.get("q")?.trim() ?? "";
    const cleaned = cleanGameTitle(qRaw);
    if (cleaned.length < 2 || cleaned.length > 120) {
      return jsonRes({ error: "q must be 2..120 characters" }, 400);
    }
    const limit = Math.max(1, Math.min(12, Number(url.searchParams.get("limit")) || 8));
    const forceVndb = url.searchParams.get("source")?.trim().toLowerCase() === "vndb";

    const edgeCache = useSharedCache && typeof caches !== "undefined" && "default" in caches ? caches.default : null;
    const keyHash = await sha256Short(`${normalizeForCompare(cleaned)}:${limit}:${forceVndb ? "vndb" : "all"}`);
    const edgeReq = edgeCache ? new Request(`${url.origin}/v1/artwork/search?k=${keyHash}`) : null;
    if (edgeCache && edgeReq) {
      const hit = await edgeCache.match(edgeReq);
      if (hit) return hit;
    }

    const allowed = await checkArtworkRateLimit(request);
    if (!allowed) {
      return jsonRes({ error: "rate limit exceeded" }, 429, { "Cache-Control": "no-store" });
    }

    const hasCjk = CJK_RE.test(cleaned);
    const [steamItems, sgdbItems, eagerVndb] = await Promise.all([
      forceVndb ? Promise.resolve<SteamSearchItem[]>([]) : searchSteamStore(fetchFn, cleaned),
      !forceVndb && sgdbKey
        ? sgdbGet<SgdbGame[]>(fetchFn, sgdbKey, `/search/autocomplete/${encodeURIComponent(cleaned)}`)
        : Promise.resolve(null),
      hasCjk || forceVndb
        ? queryVndb(fetchFn, ["search", "=", cleaned], 5, { includeScreenshots: false, token: vndbToken })
        : Promise.resolve<VndbQueryResult | null>(null),
    ]);

    const seenTitles = new Set<string>();
    const candidates: ArtworkSearchCandidate[] = [];

    for (const item of steamItems.slice(0, 6)) {
      const norm = normalizeForCompare(item.name);
      if (seenTitles.has(norm)) continue;
      seenTitles.add(norm);
      candidates.push({
        id: `steam:${item.id}`,
        source: "steam",
        title: item.name,
        subtitle: `Steam · ${item.id}`,
        steamAppId: item.id,
        coverUrl: `${STEAM_CDN}/${item.id}/header.jpg`,
      });
    }

    if (sgdbKey && sgdbItems) {
      const extraSgdb = sgdbItems
        .filter((g) => !seenTitles.has(normalizeForCompare(g.name)))
        .slice(0, 4);
      const sgdbPreviews = await Promise.all(
        extraSgdb.map(async (g) => {
          const grids = await sgdbGet<SgdbAsset[]>(
            fetchFn,
            sgdbKey,
            `/grids/game/${g.id}?dimensions=920x430,460x215&mimes=image/jpeg,image/png,image/webp&humor=false&epilepsy=false`,
          );
          const cover = pickBestSgdbAsset(grids, true);
          return { g, cover };
        }),
      );
      for (const { g, cover } of sgdbPreviews) {
        const norm = normalizeForCompare(g.name);
        if (seenTitles.has(norm)) continue;
        seenTitles.add(norm);
        candidates.push({
          id: `sgdb:${g.id}`,
          source: "steamgriddb",
          title: g.name,
          subtitle: "SteamGridDB",
          sgdbId: g.id,
          ...(cover ? { coverUrl: cover } : {}),
        });
      }
    }

    const vndbRes =
      eagerVndb ??
      (candidates.length < 3
        ? await queryVndb(fetchFn, ["search", "=", cleaned], 5, { includeScreenshots: false, token: vndbToken })
        : { items: [], rateLimited: false });

    for (const vn of vndbRes.items) {
      const norm = normalizeForCompare(vn.title);
      if (seenTitles.has(norm)) continue;
      const assets = vndbExtractAssets(vn);
      if (!assets.coverUrl) continue;
      seenTitles.add(norm);
      candidates.push({
        id: `vndb:${vn.id}`,
        source: "vndb",
        title: vn.title,
        subtitle: vn.alttitle ? `VNDB · ${vn.alttitle}` : `VNDB · ${vn.id}`,
        vndbId: vn.id,
        coverUrl: assets.coverUrl,
      });
    }

    candidates.sort((a, b) => titleMatchScore(cleaned, b.title) - titleMatchScore(cleaned, a.title));
    const payload: ArtworkSearchResponse = {
      format: 1,
      query: cleaned,
      results: candidates.slice(0, limit),
    };
    const shouldCache = useSharedCache && !(vndbRes.rateLimited && candidates.length === 0);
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

import { CJK_RE, cleanGameTitle, normalizeForCompare, titleMatchScore } from "./title.ts";
import type {
  ArtworkLookupResult,
  ArtworkSearchCandidate,
  ArtworkSearchResponse,
  ArtworkSource,
  FetchLike,
} from "./types.ts";
import {
  STEAM_CDN,
  bangumiAllTitles,
  bangumiCoverUrl,
  enrichFromSgdbByTitles,
  fetchBangumiSubjectById,
  fetchSteamAssetsByAppId,
  pickBestSgdbAsset,
  queryBangumiGames,
  queryVndb,
  searchSteamStore,
  sgdbFetchAssetsForGame,
  sgdbGet,
  vndbAllTitles,
  vndbExtractAssets,
  vndbSgdbLookupTitles,
  type BangumiSubject,
  type SgdbAsset,
  type SgdbGame,
  type SteamSearchItem,
  type VndbItem,
  type VndbQueryResult,
} from "./upstreams.ts";

export interface ResolveOutcome {
  result: ArtworkLookupResult;
  degraded: boolean;
}

export async function resolveBySteamAppId(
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

export async function resolveBySgdbId(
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

export async function resolveByVndbId(
  fetchFn: FetchLike,
  vndbId: string,
  sgdbKey: string | undefined,
  vndbToken: string | undefined,
): Promise<ResolveOutcome> {
  const vndbRes = await queryVndb(fetchFn, ["id", "=", vndbId], 1, { token: vndbToken });
  const vn = vndbRes.items[0];
  if (!vn) {
    return {
      result: { format: 1, matched: false, cachedAt: new Date().toISOString() },
      degraded: vndbRes.rateLimited,
    };
  }
  const vnAssets = vndbExtractAssets(vn);
  const enriched = await enrichFromSgdbByTitles(fetchFn, sgdbKey, vndbSgdbLookupTitles(vn), vnAssets);
  const matched = Boolean(enriched.coverUrl || enriched.heroUrl || enriched.logoUrl);
  const usedVndb = Boolean(vnAssets.coverUrl || vnAssets.heroUrl);
  const source: ArtworkSource = usedVndb && enriched.usedSgdb ? "mixed" : enriched.usedSgdb ? "steamgriddb" : "vndb";
  return {
    result: {
      format: 1,
      matched,
      ...(matched ? { source, confidence: "exact" as const } : {}),
      title: vn.title,
      vndbId: vn.id,
      ...(enriched.sgdbId ? { sgdbId: enriched.sgdbId } : {}),
      ...(enriched.coverUrl ? { coverUrl: enriched.coverUrl } : {}),
      ...(enriched.heroUrl ? { heroUrl: enriched.heroUrl } : {}),
      ...(enriched.logoUrl ? { logoUrl: enriched.logoUrl } : {}),
      cachedAt: new Date().toISOString(),
    },
    degraded: false,
  };
}

export async function resolveByBangumiId(
  fetchFn: FetchLike,
  bangumiId: number,
  sgdbKey: string | undefined,
  bangumiToken?: string,
): Promise<ArtworkLookupResult> {
  const bgm = await fetchBangumiSubjectById(fetchFn, bangumiId, bangumiToken);
  if (!bgm) return { format: 1, matched: false, cachedAt: new Date().toISOString() };
  const cover = bangumiCoverUrl(bgm);
  const enriched = await enrichFromSgdbByTitles(fetchFn, sgdbKey, bangumiAllTitles(bgm), { coverUrl: cover });
  const matched = Boolean(enriched.coverUrl || enriched.heroUrl || enriched.logoUrl);
  const source: ArtworkSource =
    cover && enriched.usedSgdb ? "mixed" : enriched.usedSgdb ? "steamgriddb" : "bangumi";
  return {
    format: 1,
    matched,
    ...(matched ? { source, confidence: "exact" as const } : {}),
    title: bgm.name_cn?.trim() || bgm.name,
    bangumiId: bgm.id,
    ...(enriched.sgdbId ? { sgdbId: enriched.sgdbId } : {}),
    ...(enriched.coverUrl ? { coverUrl: enriched.coverUrl } : {}),
    ...(enriched.heroUrl ? { heroUrl: enriched.heroUrl } : {}),
    ...(enriched.logoUrl ? { logoUrl: enriched.logoUrl } : {}),
    cachedAt: new Date().toISOString(),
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

function scoreBangumiCandidates(cleaned: string, items: BangumiSubject[]) {
  return items
    .map((item) => ({
      item,
      score: Math.max(...bangumiAllTitles(item).map((t) => titleMatchScore(cleaned, t))),
    }))
    .sort((a, b) => b.score - a.score)[0];
}

export async function resolveByTitle(
  fetchFn: FetchLike,
  rawTitle: string,
  sgdbKey: string | undefined,
  vndbToken: string | undefined,
  bangumiToken?: string,
): Promise<ResolveOutcome> {
  const cleaned = cleanGameTitle(rawTitle);
  if (!cleaned) {
    return { result: { format: 1, matched: false, cachedAt: new Date().toISOString() }, degraded: false };
  }

  const hasCjk = CJK_RE.test(cleaned);
  // Query VNDB eagerly only for CJK titles; Latin titles hit Steam + SGDB first and
  // fall back to VNDB only when both miss, protecting VNDB's 200 req/5min & 1s/min SQL quota.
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
    const enriched = await enrichFromSgdbByTitles(fetchFn, sgdbKey, vndbSgdbLookupTitles(vn), vnAssets);
    const matched = Boolean(enriched.coverUrl || enriched.heroUrl || enriched.logoUrl);
    if (matched) {
      return {
        result: {
          format: 1,
          matched: true,
          source:
            enriched.usedSgdb && (vnAssets.coverUrl || vnAssets.heroUrl)
              ? "mixed"
              : enriched.usedSgdb
                ? "steamgriddb"
                : "vndb",
          confidence: bestVndb.score >= 0.96 ? "exact" : "high",
          title: vn.title,
          vndbId: vn.id,
          ...(enriched.sgdbId ? { sgdbId: enriched.sgdbId } : {}),
          ...(enriched.coverUrl ? { coverUrl: enriched.coverUrl } : {}),
          ...(enriched.heroUrl ? { heroUrl: enriched.heroUrl } : {}),
          ...(enriched.logoUrl ? { logoUrl: enriched.logoUrl } : {}),
          cachedAt: new Date().toISOString(),
        },
        degraded: false,
      };
    }
  }

  // Last-resort CJK fallback: Bangumi Games (covers domestic Galgames, fresh translations,
  // and non-VN Japanese RPG/doujin games that VNDB rejects), then chains into SteamGridDB.
  let bgmRateLimited = false;
  if (hasCjk) {
    const bgmRes = await queryBangumiGames(fetchFn, cleaned, 5, bangumiToken);
    bgmRateLimited = bgmRes.rateLimited;
    const bestBgm = scoreBangumiCandidates(cleaned, bgmRes.items);
    if (bestBgm && bestBgm.score >= 0.75) {
      const bgm = bestBgm.item;
      const cover = bangumiCoverUrl(bgm);
      const enriched = await enrichFromSgdbByTitles(fetchFn, sgdbKey, bangumiAllTitles(bgm), { coverUrl: cover });
      const matched = Boolean(enriched.coverUrl || enriched.heroUrl || enriched.logoUrl);
      if (matched) {
        return {
          result: {
            format: 1,
            matched: true,
            source: cover && enriched.usedSgdb ? "mixed" : enriched.usedSgdb ? "steamgriddb" : "bangumi",
            confidence: bestBgm.score >= 0.96 ? "exact" : "high",
            title: bgm.name_cn?.trim() || bgm.name,
            bangumiId: bgm.id,
            ...(enriched.sgdbId ? { sgdbId: enriched.sgdbId } : {}),
            ...(enriched.coverUrl ? { coverUrl: enriched.coverUrl } : {}),
            ...(enriched.heroUrl ? { heroUrl: enriched.heroUrl } : {}),
            ...(enriched.logoUrl ? { logoUrl: enriched.logoUrl } : {}),
            cachedAt: new Date().toISOString(),
          },
          degraded: false,
        };
      }
    }
  }

  return {
    result: { format: 1, matched: false, cachedAt: new Date().toISOString() },
    degraded: vndbRes.rateLimited || bgmRateLimited,
  };
}

export async function searchArtwork(
  fetchFn: FetchLike,
  cleaned: string,
  limit: number,
  sourceFilter: string,
  sgdbKey: string | undefined,
  vndbToken: string | undefined,
  bangumiToken?: string,
): Promise<{ payload: ArtworkSearchResponse; degradedEmpty: boolean }> {
  const forceVndb = sourceFilter === "vndb";
  const forceBangumi = sourceFilter === "bangumi";
  const hasCjk = CJK_RE.test(cleaned);

  const [steamItems, sgdbItems, eagerVndb] = await Promise.all([
    forceVndb || forceBangumi ? Promise.resolve<SteamSearchItem[]>([]) : searchSteamStore(fetchFn, cleaned),
    !forceVndb && !forceBangumi && sgdbKey
      ? sgdbGet<SgdbGame[]>(fetchFn, sgdbKey, `/search/autocomplete/${encodeURIComponent(cleaned)}`)
      : Promise.resolve(null),
    !forceBangumi && (hasCjk || forceVndb)
      ? queryVndb(fetchFn, ["search", "=", cleaned], 5, { includeScreenshots: false, token: vndbToken })
      : Promise.resolve<VndbQueryResult | null>(null),
  ]);

  const seenTitles = new Set<string>();
  const scoredCandidates: Array<{ candidate: ArtworkSearchCandidate; score: number }> = [];

  for (const item of steamItems.slice(0, 6)) {
    const norm = normalizeForCompare(item.name);
    if (seenTitles.has(norm)) continue;
    seenTitles.add(norm);
    scoredCandidates.push({
      score: titleMatchScore(cleaned, item.name),
      candidate: {
        id: `steam:${item.id}`,
        source: "steam",
        title: item.name,
        subtitle: `Steam · ${item.id}`,
        steamAppId: item.id,
        coverUrl: `${STEAM_CDN}/${item.id}/header.jpg`,
      },
    });
  }

  if (sgdbKey && sgdbItems) {
    const extraSgdb = sgdbItems.filter((g) => !seenTitles.has(normalizeForCompare(g.name))).slice(0, 4);
    const sgdbPreviews = await Promise.all(
      extraSgdb.map(async (g) => {
        const wideGrids = await sgdbGet<SgdbAsset[]>(
          fetchFn,
          sgdbKey,
          `/grids/game/${g.id}?dimensions=920x430,460x215&mimes=image/jpeg,image/png,image/webp&humor=false&epilepsy=false`,
        );
        let cover = pickBestSgdbAsset(wideGrids, true);
        if (!cover) {
          const anyGrids = await sgdbGet<SgdbAsset[]>(
            fetchFn,
            sgdbKey,
            `/grids/game/${g.id}?mimes=image/jpeg,image/png,image/webp&humor=false&epilepsy=false`,
          );
          cover = pickBestSgdbAsset(anyGrids, true);
        }
        return { g, cover };
      }),
    );
    for (const { g, cover } of sgdbPreviews) {
      const norm = normalizeForCompare(g.name);
      if (seenTitles.has(norm)) continue;
      seenTitles.add(norm);
      scoredCandidates.push({
        score: titleMatchScore(cleaned, g.name),
        candidate: {
          id: `sgdb:${g.id}`,
          source: "steamgriddb",
          title: g.name,
          subtitle: "SteamGridDB",
          sgdbId: g.id,
          ...(cover ? { coverUrl: cover } : {}),
        },
      });
    }
  }

  const vndbRes =
    eagerVndb ??
    (!forceBangumi && scoredCandidates.length < 3
      ? await queryVndb(fetchFn, ["search", "=", cleaned], 5, { includeScreenshots: false, token: vndbToken })
      : { items: [], rateLimited: false });

  for (const vn of vndbRes.items) {
    const norm = normalizeForCompare(vn.title);
    if (seenTitles.has(norm)) continue;
    const assets = vndbExtractAssets(vn);
    if (!assets.coverUrl) continue;
    seenTitles.add(norm);
    const score = Math.max(...vndbAllTitles(vn).map((t) => titleMatchScore(cleaned, t)));
    scoredCandidates.push({
      score,
      candidate: {
        id: `vndb:${vn.id}`,
        source: "vndb",
        title: vn.title,
        subtitle: vn.alttitle ? `VNDB · ${vn.alttitle}` : `VNDB · ${vn.id}`,
        vndbId: vn.id,
        coverUrl: assets.coverUrl,
      },
    });
  }

  let bgmRateLimited = false;
  if (forceBangumi || (hasCjk && scoredCandidates.length < 3)) {
    const bgmRes = await queryBangumiGames(fetchFn, cleaned, 5, bangumiToken);
    bgmRateLimited = bgmRes.rateLimited;
    for (const bgm of bgmRes.items) {
      const displayTitle = bgm.name_cn?.trim() || bgm.name;
      const norm = normalizeForCompare(bgm.name);
      const normCn = normalizeForCompare(displayTitle);
      if (seenTitles.has(norm) || seenTitles.has(normCn)) continue;
      const cover = bangumiCoverUrl(bgm);
      if (!cover) continue;
      seenTitles.add(norm);
      seenTitles.add(normCn);
      const score = Math.max(...bangumiAllTitles(bgm).map((t) => titleMatchScore(cleaned, t)));
      scoredCandidates.push({
        score,
        candidate: {
          id: `bgm:${bgm.id}`,
          source: "bangumi",
          title: displayTitle,
          subtitle:
            bgm.name_cn?.trim() && bgm.name !== bgm.name_cn.trim()
              ? `Bangumi · ${bgm.name}`
              : `Bangumi · ${bgm.id}`,
          bangumiId: bgm.id,
          coverUrl: cover,
        },
      });
    }
  }

  scoredCandidates.sort((a, b) => b.score - a.score);
  return {
    payload: {
      format: 1,
      query: cleaned,
      results: scoredCandidates.slice(0, limit).map((x) => x.candidate),
    },
    degradedEmpty: (vndbRes.rateLimited || bgmRateLimited) && scoredCandidates.length === 0,
  };
}

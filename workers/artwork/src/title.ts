export const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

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

const SCENE_GROUP_SUFFIX_RE =
  /[-\s]+(?:rune|codex|tenoke|flt|plaza|skidrow|razor1911|gog|p2p|darksiders|fitgirl|dodi|elamigos|tinyiso|hoodlum|empress|repack|portable)$/i;

const CJK_PACK_NOISE_RE =
  /(?:^|[\s\-_+·])(?:汉化硬盘版|中文硬盘版|硬盘版|绿色免安装版|绿色版|免安装版|免安装|精翻汉化版|精翻版|精翻|机翻版|机翻|官中版|官中|官方中文版|中文版|汉化版|简中版|繁中版|全cg(?:存档)?|全回想|完整版|整合版|正式版|去码版|步兵版|学习版|破解版|高压版|典藏版|豪华版)(?=$|[\s\-_+·])/gi;

export function isSafeHttpsUrl(raw: unknown): raw is string {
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
  // Strip bracketed release/group/date metadata (e.g. [240726][Yuzusoft], 【默示汉化组】, [GOG])
  const withoutBrackets = s
    .replace(/【[^】]{1,48}】/g, " ")
    .replace(/\[[^\]]{1,48}\]/g, " ")
    .replace(
      /[（(](?:gog|steam|repack|portable|build\s*[\d.]+|v?[\d.]+|x64|x86|win\d+|64-?bit|32-?bit|chs|cht|cn|jp|en|eng|jap|汉化[^)）]{0,16}|中文[^)）]{0,12}|硬盘版|免安装|全cg|18禁[^)）]{0,12}|同人[^)）]{0,12}|fitgirl[^)）]{0,12}|dodi[^)）]{0,12})[)）]/gi,
      " ",
    )
    .replace(/[『』「」]/g, " ");
  if (withoutBrackets.replace(/\s+/g, "").length >= 2) {
    s = withoutBrackets;
  }
  s = s.replace(/[_]+/g, " ");
  for (let pass = 0; pass < 3; pass++) {
    const next = s
      .replace(SCENE_GROUP_SUFFIX_RE, "")
      .replace(CJK_PACK_NOISE_RE, " ")
      .replace(/[-.\s]+(?:win)?(?:64|32)(?:-?bit)?$/i, "")
      .replace(/[-.\s]+(?:x64|x86|amd64|arm64)$/i, "")
      .replace(/[-.\s]+build[-.\s]*\d{3,}$/i, "")
      .replace(/[-.\s]+v?\d+(?:\.\d+){1,3}[a-z]?$/i, "")
      .trim();
    if (next === s || next.length < 2) break;
    s = next;
  }
  // Convert dot-separated scene titles (Hollow.Knight.Silksong -> Hollow Knight Silksong)
  // without breaking acronyms like S.T.A.L.K.E.R. or A.I.
  if (!/\s/.test(s) && /\./.test(s)) {
    s = s.replace(/([a-zA-Z0-9]{2,})\.(?=[a-zA-Z0-9]{2,})/g, "$1 ");
  }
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

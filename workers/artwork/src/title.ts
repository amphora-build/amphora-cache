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

const NON_BASE_EDITION_RE =
  /(?:(?:^|[\s\-:：/／~～(（【])(?:demo|trial|prologue|soundtrack|original soundtrack|ost|artbook|digital artbook|season pass|expansion pass|upgrade|dlc)|(?:体验版|体験版|试玩版|試玩版|原声音轨|原声带|原声集|美术集|设定集|升级包|季票|扩充票))(?=$|[\s\-:：/／~～)）】])/i;

const SUBTITLE_SPLIT_RE = /\s*(?:[:：~～—–]|\s+-\s+)\s*/;
const ALIAS_SPLIT_RE = /\s+[/|／｜]\s+/;

export function normalizeForCompare(raw: string): string {
  return cleanGameTitle(raw)
    .normalize("NFKC")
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

function extractBilingualSegments(cleanedNfkc: string): string[] {
  if (!CJK_RE.test(cleanedNfkc) || !/[a-zA-Z]{2,}/.test(cleanedNfkc)) return [];
  const out: string[] = [];
  const leadCjk = cleanedNfkc.match(/^([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af0-9\s·・]+?)\s+([a-zA-Z].+)$/);
  if (leadCjk) {
    out.push(leadCjk[1], leadCjk[2]);
  }
  const leadLatin = cleanedNfkc.match(/^([a-zA-Z0-9\s'’&!.,-]+?)\s+([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af].+)$/);
  if (leadLatin) {
    out.push(leadLatin[1], leadLatin[2]);
  }
  return out;
}

export function titleMatchScore(query: string, candidate: string): number {
  const cleanQ = cleanGameTitle(query).normalize("NFKC");
  const cleanC = cleanGameTitle(candidate).normalize("NFKC");
  const q = normalizeForCompare(cleanQ);
  const c = normalizeForCompare(cleanC);
  if (!q || !c) return 0;

  const candidateIsExtra = NON_BASE_EDITION_RE.test(cleanC) && !NON_BASE_EDITION_RE.test(cleanQ);
  const finish = (score: number): number => (candidateIsExtra ? Math.min(score, 0.55) : score);

  if (q === c) return finish(1.0);

  const qCompact = q.replace(/\s+/g, "");
  const cCompact = c.replace(/\s+/g, "");
  if (qCompact === cCompact) return finish(0.98);

  const minExactLen = CJK_RE.test(qCompact) ? 2 : 4;

  // Slash/pipe bilingual aliases (e.g. "Palworld / 幻兽帕鲁")
  const aliasParts = cleanC.split(ALIAS_SPLIT_RE);
  if (aliasParts.length >= 2 && aliasParts.length <= 3 && qCompact.length >= minExactLen) {
    for (const part of aliasParts) {
      const pCompact = normalizeForCompare(part).replace(/\s+/g, "");
      if (pCompact && pCompact === qCompact) return finish(0.96);
    }
  }

  // Space-separated bilingual titles (e.g. "暖雪 Warm Snow", "仁王2 Complete Edition")
  if (qCompact.length >= minExactLen) {
    for (const seg of extractBilingualSegments(cleanC)) {
      const sCompact = normalizeForCompare(seg).replace(/\s+/g, "");
      if (sCompact && sCompact === qCompact) return finish(0.92);
    }
  }

  // Candidate with subtitle after separator (e.g. "太吾绘卷：天幕心帷", "The Witcher 3: Wild Hunt")
  const subParts = cleanC.split(SUBTITLE_SPLIT_RE);
  if (subParts.length >= 2 && qCompact.length >= minExactLen) {
    const baseCompact = normalizeForCompare(subParts[0]).replace(/\s+/g, "");
    if (baseCompact && baseCompact === qCompact) return finish(0.86);
  }

  if (qCompact.length >= 3 && cCompact.length >= 3) {
    if (cCompact.includes(qCompact) || qCompact.includes(cCompact)) {
      const ratio = Math.min(qCompact.length, cCompact.length) / Math.max(qCompact.length, cCompact.length);
      if (ratio >= 0.6) return finish(0.72 + ratio * 0.23);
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
  return finish(union > 0 ? inter / union : 0);
}

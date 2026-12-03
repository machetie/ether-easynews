// Hosted Easynews source plugin for Ether (ported from drondeseries/easyznab + Lystad93/Easynews_as_indexer_x).
// Runs in QuickJS inside Ether: no external imports, no filesystem, uses synchronous ether global.

type Request = {
  method: string;
  path: string;
  query?: Record<string, string[] | string>;
  headers?: Record<string, string>;
  body?: unknown;
};

type EasynewsSettings = {
  username: string;
  advancedSearch: boolean;
  sortOrder: "size" | "relevance" | "newest";
  minSizeMb: number;
  minDurationSec: number;
  discardLowQuality: boolean;
  allowPassworded: boolean;
  dedupKeepNewest: boolean;
  ignoreSeasonPacks: boolean;
  strictMatch: boolean;
  stripStopwords: boolean;
  transliterateNorwegian: boolean;
  fallbackSearch: boolean;
  customTitles: string;
  extraTerms: string;
  requireSubs: string;
  queryReplace: string;
  excludeRegex: string;
  maxPages: number;
  maxResults: number;
};

const DEFAULT_SETTINGS: EasynewsSettings = {
  username: "",
  advancedSearch: false,
  sortOrder: "size",
  minSizeMb: 100,
  minDurationSec: 360,
  discardLowQuality: true,
  allowPassworded: true,
  dedupKeepNewest: true,
  ignoreSeasonPacks: true,
  strictMatch: true,
  stripStopwords: true,
  transliterateNorwegian: false,
  fallbackSearch: true,
  customTitles: "",
  extraTerms: "",
  requireSubs: "",
  queryReplace: "",
  excludeRegex: "",
  maxPages: 1,
  maxResults: 25,
};

const DEFAULT_CUSTOM_TITLES: Record<string, string[]> = {
  "Walking Dead": ["The Walking Dead"],
  "Fast and Furious": ["The Fast and the Furious"],
  "Fast X": ["Fast and Furious 10", "Fast X"],
  "The Avengers": ["Marvels The Avengers", "Marvels Avengers"],
  "Wednesday": ["Addams Family Wednesday"],
  "Norsemen": ["Vikingane"],
  "Lilyhammer": ["Lilyhammer"],
  "Ikke lov a le pa hytta": ["Ikke lov aa le paa hytta"],
};

const EASYNEWS_BASE = "https://members.easynews.com";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) EasynewsEther/1.0";
const VIDEO_EXTS = new Set([
  ".mkv", ".mp4", ".m4v", ".avi", ".ts", ".mov", ".wmv", ".mpg", ".mpeg", ".flv", ".webm",
]);
const ADV_FILE_EXTS = "m4v,3gp,mov,divx,xvid,wmv,avi,mpg,mpeg,mp4,mkv,avc,flv,webm";
const STOPWORDS = new Set(["the", "a", "an", "and", "of", "in", "for", "on"]);
const NOISE_WORDS = new Set(["remastered", "extended", "uncut", "director", "cut", "special", "edition", "imax"]);

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const IMDB_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BATCH_ENTRIES = 40;
const MAX_FALLBACK_QUERIES = 6;
const MAX_EXTRA_PAGE_FETCHES = 4;

const TRASH_REJECTION_RE = /\b(?:cam|camrip|hdcam|hd-cam|telesync|telecine|tc|ts|hdts|hd-ts|scr|screener|dvdscr|dvdscreener|bdscr|3d|sbs|ou|h-sbs|h-ou|half-sbs|half-ou|hsbs|hou|halfsbs|halfou|hc|korsub|korean(?:[._\s])*sub)\b/i;
const YEAR_RE = /\b(19[2-9]\d|20[0-2]\d)\b/;
const QUALITY_RE = /(2160|1440|1080|720|480|360)\s*(p|i)?/i;
const SEASON_EP_RE = /(?:s(\d{1,2})[\s._-]*e(\d{1,3})|(?<!\d)(\d{1,2})x(\d{1,3})(?!\d)|\b(?:season|seizoen|saison|staffel|temporada|series)[\s._-]*(\d{1,2})\b|\bep(?:isode)?[\s._-]*(\d{1,3})\b)/i;
const RANGE_EP_RE = /\bs(\d{1,2})[\s._-]*e(\d{1,3})[\s._-]*(?:-|to|e)[\s._-]*e?(\d{1,3})\b/i;
const RANGE_X_RE = /\b(\d{1,2})x(\d{1,3})[\s._-]*(?:-|to)[\s._-]*(\d{1,3})\b/i;
const TAIL_RE = /\s+(?=(?:s\d{1,2}(?:e\d{1,3})?|e\d{1,3}|\d{3,4}p)(?:\b|$))/i;

const LANG_GROUPS: Array<[string, string, string[]]> = [
  ["nor", "no", ["no", "nb", "nn", "nob", "nno", "nor"]],
  ["eng", "en", ["en", "eng"]],
  ["swe", "sv", ["sv", "swe"]],
  ["dan", "da", ["da", "dan"]],
  ["fin", "fi", ["fi", "fin"]],
  ["isl", "is", ["is", "ice", "isl"]],
  ["ara", "ar", ["ar", "ara"]],
  ["ger", "de", ["de", "ger", "deu"]],
  ["fre", "fr", ["fr", "fre", "fra"]],
  ["spa", "es", ["es", "spa"]],
  ["ita", "it", ["it", "ita"]],
  ["dut", "nl", ["nl", "dut", "nld"]],
  ["por", "pt", ["pt", "por"]],
  ["rus", "ru", ["ru", "ru", "rus"]],
  ["pol", "pl", ["pl", "pol"]],
  ["cze", "cs", ["cs", "cze", "ces"]],
  ["gre", "el", ["el", "gre", "ell"]],
  ["rum", "ro", ["ro", "rum", "ron"]],
  ["slo", "sk", ["sk", "slo", "slk"]],
  ["chi", "zh", ["zh", "chi", "zho"]],
  ["hrv", "hr", ["hr", "hrv"]],
  ["hun", "hu", ["hu", "hun"]],
  ["jpn", "ja", ["ja", "jpn"]],
  ["kor", "ko", ["ko", "kor"]],
  ["tur", "tr", ["tr", "tur"]],
  ["ukr", "uk", ["uk", "ukr"]],
  ["vie", "vi", ["vi", "vie"]],
  ["tha", "th", ["th", "tha"]],
];

const LANG_CANON: Record<string, string> = {};
const LANG_ISO1: Record<string, string> = {};
for (const [canon, iso1, aliases] of LANG_GROUPS) {
  LANG_ISO1[canon] = iso1;
  for (const alias of aliases) {
    LANG_CANON[alias] = canon;
    LANG_ISO1[alias] = iso1;
  }
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64EncodeUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(triple >> 18) & 0x3f];
    out += B64_ALPHABET[(triple >> 12) & 0x3f];
    out += has1 ? B64_ALPHABET[(triple >> 6) & 0x3f] : "=";
    out += has2 ? B64_ALPHABET[triple & 0x3f] : "=";
  }
  return out;
}

function fnv1aHex(str: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function q(req: Request, key: string): string {
  const v = req.query?.[key];
  if (Array.isArray(v)) return (v[0] || "").trim();
  return typeof v === "string" ? v.trim() : "";
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function readSettings(): EasynewsSettings {
  let raw: Record<string, unknown> = {};
  try {
    raw = (ether.settings.get() || {}) as Record<string, unknown>;
  } catch {
    raw = {};
  }
  return normalizeSettings(raw);
}

function normalizeSettings(raw: Record<string, unknown>): EasynewsSettings {
  const num = (v: unknown, def: number, minVal: number, maxVal: number): number => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    if (!Number.isFinite(n)) return def;
    return Math.min(maxVal, Math.max(minVal, Math.floor(n)));
  };
  const bool = (v: unknown, def: boolean): boolean => {
    if (typeof v === "boolean") return v;
    if (typeof v === "string") {
      const low = v.trim().toLowerCase();
      if (low === "true" || low === "1" || low === "yes") return true;
      if (low === "false" || low === "0" || low === "no") return false;
    }
    return def;
  };
  const str = (v: unknown, def: string): string => (typeof v === "string" ? v.trim() : def);

  const sortRaw = str(raw.sortOrder, DEFAULT_SETTINGS.sortOrder);

  return {
    username: str(raw.username, DEFAULT_SETTINGS.username),
    advancedSearch: bool(raw.advancedSearch, DEFAULT_SETTINGS.advancedSearch),
    sortOrder: sortRaw === "relevance" || sortRaw === "newest" ? sortRaw : "size",
    minSizeMb: num(raw.minSizeMb, DEFAULT_SETTINGS.minSizeMb, 0, 500000),
    minDurationSec: num(raw.minDurationSec, DEFAULT_SETTINGS.minDurationSec, 0, 86400),
    discardLowQuality: bool(raw.discardLowQuality, DEFAULT_SETTINGS.discardLowQuality),
    allowPassworded: bool(raw.allowPassworded, DEFAULT_SETTINGS.allowPassworded),
    dedupKeepNewest: bool(raw.dedupKeepNewest, DEFAULT_SETTINGS.dedupKeepNewest),
    ignoreSeasonPacks: bool(raw.ignoreSeasonPacks, DEFAULT_SETTINGS.ignoreSeasonPacks),
    strictMatch: bool(raw.strictMatch, DEFAULT_SETTINGS.strictMatch),
    stripStopwords: bool(raw.stripStopwords, DEFAULT_SETTINGS.stripStopwords),
    transliterateNorwegian: bool(raw.transliterateNorwegian, DEFAULT_SETTINGS.transliterateNorwegian),
    fallbackSearch: bool(raw.fallbackSearch, DEFAULT_SETTINGS.fallbackSearch),
    customTitles: typeof raw.customTitles === "string" ? raw.customTitles : DEFAULT_SETTINGS.customTitles,
    extraTerms: str(raw.extraTerms, DEFAULT_SETTINGS.extraTerms),
    requireSubs: str(raw.requireSubs, DEFAULT_SETTINGS.requireSubs),
    queryReplace: typeof raw.queryReplace === "string" ? raw.queryReplace : DEFAULT_SETTINGS.queryReplace,
    excludeRegex: str(raw.excludeRegex, DEFAULT_SETTINGS.excludeRegex),
    maxPages: num(raw.maxPages, DEFAULT_SETTINGS.maxPages, 1, 3),
    maxResults: num(raw.maxResults, DEFAULT_SETTINGS.maxResults, 1, 100),
  };
}

function readPassword(): string {
  try {
    const p = ether.secret.get("password");
    return typeof p === "string" ? p : "";
  } catch {
    return "";
  }
}

function authHeader(username: string, password: string): string {
  return "Basic " + base64EncodeUtf8(username + ":" + password);
}

function parseDurationMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== "string") return fallbackMs;
  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    matched = true;
    const val = parseFloat(m[1]);
    if (m[2] === "ms") total += val;
    else if (m[2] === "s") total += val * 1000;
    else if (m[2] === "m") total += val * 60000;
    else if (m[2] === "h") total += val * 3600000;
  }
  return matched && total > 0 ? Math.floor(total) : fallbackMs;
}

function callBudgetTimeoutMs(capMs: number): number {
  try {
    const lim = ether.runtime.limits();
    const dl = parseDurationMs(lim?.deadline, 15000);
    return Math.max(1000, Math.min(capMs, dl - 1500));
  } catch {
    return capMs;
  }
}

// ── Query Rewriting & Transliteration ─────────────────────────────────────────

type ReplaceRule = {
  core: string;
  to: string;
  anchor: "substr" | "prefix" | "suffix" | "contains";
  regex?: RegExp;
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileRule(matchStr: string, toStr: string): ReplaceRule {
  const core = matchStr.replace(/^\*+|\*+$/g, "").trim();
  const starts = matchStr.endsWith("*") && !matchStr.startsWith("*");
  const ends = matchStr.startsWith("*") && !matchStr.endsWith("*");
  const contains = matchStr.startsWith("*") && matchStr.endsWith("*");
  if (starts) return { core, to: toStr, anchor: "prefix" };
  if (ends) return { core, to: toStr, anchor: "suffix" };
  if (contains) return { core, to: toStr, anchor: "contains" };
  return {
    core,
    to: toStr,
    anchor: "substr",
    regex: new RegExp("(^|[^\\w])" + escapeRegExp(core) + "(?=$|[^\\w])", "i"),
  };
}

function parseQueryReplaceRules(raw: string): ReplaceRule[] {
  const trimmed = (raw || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const out: ReplaceRule[] = [];
        for (const item of parsed) {
          if (item && typeof item === "object") {
            const m = String((item as Record<string, unknown>).match || "").trim();
            const t = String((item as Record<string, unknown>).to || "").trim();
            if (m) out.push(compileRule(m, t));
          }
        }
        return out;
      }
    } catch {
      // Fall through to simple format.
    }
  }
  const out: ReplaceRule[] = [];
  for (const partRaw of trimmed.split(/;;|\n/)) {
    const part = partRaw.trim();
    if (!part || part.startsWith("#")) continue;
    const idx = part.indexOf("=>");
    if (idx < 0) continue;
    const m = part.slice(0, idx).trim();
    const t = part.slice(idx + 2).trim();
    if (m) out.push(compileRule(m, t));
  }
  return out;
}

function applyQueryReplace(title: string, rules: ReplaceRule[]): string {
  if (!rules.length || !title) return title;
  const tailMatch = TAIL_RE.exec(title);
  const head = tailMatch ? title.slice(0, tailMatch.index) : title;
  const tail = tailMatch ? title.slice(tailMatch.index) : "";
  const low = head.toLowerCase();

  for (const rule of rules) {
    const coreLow = rule.core.toLowerCase();
    if (rule.anchor === "prefix") {
      if (low.startsWith(coreLow)) {
        const rep = rule.to || rule.core;
        return ((rep ? rep + tail : title)).replace(/\s+/g, " ").trim();
      }
    } else if (rule.anchor === "suffix") {
      if (low.endsWith(coreLow)) {
        const rep = rule.to || rule.core;
        return ((rep ? rep + tail : title)).replace(/\s+/g, " ").trim();
      }
    } else if (rule.anchor === "contains") {
      if (low.includes(coreLow)) {
        const rep = rule.to || rule.core;
        return ((rep ? rep + tail : title)).replace(/\s+/g, " ").trim();
      }
    } else if (rule.regex) {
      const m = rule.regex.exec(head);
      if (m) {
        const repText = rule.to || rule.core;
        const replaced = head.replace(rule.regex, (_full, lead: string) => (lead || "") + repText);
        return (replaced + tail).replace(/\s+/g, " ").trim();
      }
    }
  }
  return title;
}

function parseCustomTitles(raw: string): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  for (const [k, vals] of Object.entries(DEFAULT_CUSTOM_TITLES)) {
    merged[k] = vals.slice();
  }
  const trimmed = (raw || "").trim();
  if (!trimmed) return merged;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (k.startsWith("_") || !k.trim()) continue;
          const list = Array.isArray(v)
            ? v.map((x) => String(x || "").trim()).filter(Boolean)
            : typeof v === "string" && v.trim()
              ? [v.trim()]
              : [];
          if (list.length > 0) merged[k.trim()] = list;
        }
        return merged;
      }
    } catch {
      // Ignore malformed JSON.
    }
  }

  for (const partRaw of trimmed.split(/;;|\n/)) {
    const part = partRaw.trim();
    if (!part || part.startsWith("#")) continue;
    const idx = part.indexOf("=>");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const rhs = part.slice(idx + 2).trim();
    if (!k || !rhs) continue;
    const list = rhs.split(",").map((s) => s.trim()).filter(Boolean);
    if (list.length > 0) merged[k] = list;
  }
  return merged;
}

function alternativeTitles(title: string, rawCustom: string): string[] {
  const tTrim = (title || "").trim();
  if (!tTrim) return [];
  const tLow = tTrim.toLowerCase();
  const map = parseCustomTitles(rawCustom);
  const seen = new Set<string>([tLow]);
  const out: string[] = [];

  for (const [canon, aliases] of Object.entries(map)) {
    const cLow = canon.trim().toLowerCase();
    if (!cLow) continue;
    if (tLow === cLow || (cLow.length >= 3 && (tLow.includes(cLow) || cLow.includes(tLow)))) {
      for (const a of aliases) {
        const clean = a.trim();
        const aLow = clean.toLowerCase();
        if (clean && !seen.has(aLow)) {
          seen.add(aLow);
          out.push(clean);
        }
      }
    }
  }
  return out;
}

function mapChars(text: string, table: Record<string, string>): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    out += table[ch] !== undefined ? table[ch] : ch;
  }
  return out;
}

const NO_MAP: Record<string, string> = { "æ": "ae", "Æ": "Ae", "ø": "oe", "Ø": "Oe", "å": "aa", "Å": "Aa" };
const DIGRAPH_MAP: Record<string, string> = {
  "æ": "ae", "Æ": "Ae", "ø": "oe", "Ø": "Oe", "å": "aa", "Å": "Aa",
  "ä": "ae", "Ä": "Ae", "ö": "oe", "Ö": "Oe", "ü": "ue", "Ü": "Ue", "ß": "ss",
};
const BARE_MAP: Record<string, string> = {
  "æ": "ae", "Æ": "Ae", "ø": "o", "Ø": "O", "å": "a", "Å": "A",
  "ä": "a", "Ä": "A", "ö": "o", "Ö": "O", "ü": "u", "Ü": "U", "ß": "ss",
};
const PRESTRIP_MAP: Record<string, string> = {
  "ø": "o", "Ø": "O", "å": "a", "Å": "A", "æ": "ae", "Æ": "Ae",
  "ß": "ss", "đ": "d", "Đ": "D", "ł": "l", "Ł": "L",
};

function stripAccents(text: string): string {
  const pre = mapChars(text, PRESTRIP_MAP);
  try {
    return pre.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  } catch {
    return pre;
  }
}

function spellingVariants(title: string): string[] {
  if (!title) return [];
  const out: string[] = [];
  for (const conv of [mapChars(title, DIGRAPH_MAP), mapChars(title, BARE_MAP), stripAccents(title)]) {
    const c = conv.trim();
    if (c && c !== title && !out.includes(c)) out.push(c);
  }
  return out;
}

function stripStopwordsFromQuery(qStr: string): string {
  const words = qStr.split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
  return kept.length >= 2 ? kept.join(" ") : qStr;
}

function sanitizeOutboundQuery(qStr: string): string {
  return qStr
    .replace(/['’`]/g, "")
    .replace(/[:;/\\"()[\]{}!?^~*+|&,]+/g, " ")
    .replace(/(?:^|\s)-+(?=\s|$)/g, " ")
    .replace(/(?:^|\s)-+(\S)/g, " $1")
    .replace(/\s+/g, " ")
    .trim();
}

function buildOutboundQuery(rawTitle: string, suffix: string, settings: EasynewsSettings): string {
  let qOut = (rawTitle + suffix).trim();
  const rules = parseQueryReplaceRules(settings.queryReplace);
  if (rules.length > 0) qOut = applyQueryReplace(qOut, rules);
  if (settings.transliterateNorwegian) qOut = mapChars(qOut, NO_MAP);
  qOut = sanitizeOutboundQuery(qOut);
  if (settings.stripStopwords) qOut = stripStopwordsFromQuery(qOut);
  return qOut;
}

// ── Media ID & Title Resolution ───────────────────────────────────────────────

type ParsedRequest = {
  mediaType: "movie" | "series";
  imdbId: string;
  tmdbId: string;
  season?: number;
  episode?: number;
  isPack: boolean;
  title: string;
  year?: number;
};

function parseIntStrict(s: string): number | undefined {
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : undefined;
}

function resolveImdbViaCinemeta(mediaType: "movie" | "series", imdbId: string): { title: string; year?: number } | null {
  const cacheKey = "imdb:" + imdbId;
  try {
    const raw = ether.kv.get(cacheKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.title === "string" && Date.now() - Number(parsed.ts || 0) < IMDB_CACHE_TTL_MS) {
        return { title: parsed.title, year: typeof parsed.year === "number" ? parsed.year : undefined };
      }
    }
  } catch {
    // Ignore cache errors.
  }

  const types = mediaType === "movie" ? ["movie", "series"] : ["series", "movie"];
  for (const t of types) {
    try {
      const resp = ether.http.fetch({
        method: "GET",
        url: `https://v3-cinemeta.strem.io/meta/${t}/${encodeURIComponent(imdbId)}.json`,
        timeoutMs: 3000,
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      });
      if (resp.status === 200 && resp.body) {
        const doc = JSON.parse(resp.body);
        const meta = doc?.meta;
        const name = typeof meta?.name === "string" ? meta.name.trim() : "";
        if (name) {
          const yMatch = YEAR_RE.exec(String(meta?.releaseInfo || meta?.year || ""));
          const year = yMatch ? Number(yMatch[1]) : undefined;
          try {
            ether.kv.put(cacheKey, JSON.stringify({ title: name, year, ts: Date.now() }));
          } catch {
            // Non-fatal.
          }
          return { title: name, year };
        }
      }
    } catch {
      // Try next type.
    }
  }
  return null;
}

function parseStreamRequest(req: Request): ParsedRequest | null {
  const m = /^\/stream\/(movie|series)\/([^/]+)\.json$/.exec(req.path);
  if (!m) return null;
  const mediaType = m[1] as "movie" | "series";
  const rawId = safeDecode(m[2]).trim();
  if (!rawId) return null;

  const parts = rawId.split(":");
  let imdbId = "";
  let tmdbId = "";
  let idSeason: number | undefined;
  let idEpisode: number | undefined;

  if (/^tt\d+$/i.test(parts[0])) {
    imdbId = parts[0].toLowerCase();
    if (mediaType === "series") {
      if (parts.length >= 2) idSeason = parseIntStrict(parts[1]);
      if (parts.length >= 3) idEpisode = parseIntStrict(parts[2]);
    }
  } else if (parts[0].toLowerCase() === "tmdb" && /^\d+$/.test(parts[1] || "")) {
    tmdbId = parts[1];
    if (mediaType === "series") {
      if (parts.length >= 3) idSeason = parseIntStrict(parts[2]);
      if (parts.length >= 4) idEpisode = parseIntStrict(parts[3]);
    }
  } else {
    return null;
  }

  if (!imdbId) {
    const hintImdb = q(req, "imdbId").toLowerCase();
    if (/^tt\d+$/.test(hintImdb)) imdbId = hintImdb;
  }
  if (!tmdbId) {
    const hintTmdb = q(req, "tmdbId");
    if (/^\d+$/.test(hintTmdb)) tmdbId = hintTmdb;
  }

  const qSeason = parseIntStrict(q(req, "season"));
  const qEpisode = parseIntStrict(q(req, "episode"));
  const season = idSeason !== undefined ? idSeason : qSeason;
  const episode = idEpisode !== undefined ? idEpisode : qEpisode;
  const packFlag = q(req, "pack") === "1" || q(req, "pack").toLowerCase() === "true";
  const isPack = mediaType === "series" && (packFlag || (season !== undefined && episode === undefined));

  let title = q(req, "title");
  let year = parseIntStrict(q(req, "year"));

  if (!title && imdbId) {
    const resolved = resolveImdbViaCinemeta(mediaType, imdbId);
    if (resolved) {
      title = resolved.title;
      if (!year && resolved.year) year = resolved.year;
    }
  }

  return { mediaType, imdbId, tmdbId, season, episode, isPack, title, year };
}

// ── Easynews HTTP Search & Cache ──────────────────────────────────────────────

type SlimRow = {
  hash: string;
  itemId: string;
  fn: string;
  displayFn: string;
  ext: string;
  sig: string;
  size: number;
  subject: string;
  poster: string;
  posted: unknown;
  durRaw: unknown;
  fullres: string;
  passwd: boolean;
  virus: boolean;
  ftype: string;
  alangs: string[];
  slangs: string[];
  vcodec: string;
  acodec: string;
  bps: number;
};

type SearchPayload = {
  downURL: string;
  dlFarm: string;
  dlPort: string;
  sid: string;
  numPages: number;
  rows: SlimRow[];
  ts?: number;
};

function buildSearchUrl(query: string, settings: EasynewsSettings, perPage: number, fileType?: string, page = 1): string {
  const s1 = "relevance";
  const s2 = settings.sortOrder === "size" ? "dsize" : settings.sortOrder === "newest" ? "dtime" : "";

  const params: Array<[string, string]> = [
    ["fly", "2"],
    ["sb", "1"],
    ["pno", String(page)],
    ["pby", String(perPage)],
    ["u", "1"],
    ["chxu", "1"],
    ["chxgx", "1"],
    ["st", settings.advancedSearch ? "adv" : "basic"],
    ["gps", query],
    ["vv", "1"],
    ["safeO", "0"],
    ["s1", s1],
    ["s1d", "-"],
  ];
  if (s2) params.push(["s2", s2], ["s2d", "-"]);
  if (settings.advancedSearch) {
    params.push(["gx", "1"], ["sS", "3"], ["spamf", "1"], ["fex", ADV_FILE_EXTS]);
  }
  let qs = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  if (fileType) qs += `&fty%5B%5D=${encodeURIComponent(fileType)}`;

  return `${EASYNEWS_BASE}/3.0/api/search?${qs}`;
}

function parseByteSize(v: unknown): number {
  if (typeof v === "number") {
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  }
  if (typeof v !== "string") return 0;
  const s = v.trim();
  if (!s) return 0;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]i?b|b)$/i.exec(s);
  if (!m) return 0;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const unit = m[2].toLowerCase();
  let mult = 1;
  if (unit.startsWith("k")) mult = 1024;
  else if (unit.startsWith("m")) mult = 1024 * 1024;
  else if (unit.startsWith("g")) mult = 1024 * 1024 * 1024;
  else if (unit.startsWith("t")) mult = 1024 * 1024 * 1024 * 1024;
  return Math.floor(num * mult);
}

function toStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean);
  if (typeof v === "string") return v.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return [];
}

function parseEasynewsJson(rawBody: string): SearchPayload {
  const trimmed = (rawBody || "").trimStart();
  if (!trimmed) {
    return { downURL: "", dlFarm: "", dlPort: "", sid: "", numPages: 1, rows: [] };
  }
  if (trimmed.startsWith("<")) {
    throw { code: "auth", message: "Easynews returned an HTML page instead of search JSON. Verify your credentials." };
  }
  const doc = JSON.parse(rawBody);
  const rawRows: unknown[] = Array.isArray(doc?.data) ? doc.data : [];
  let downURL = typeof doc?.downURL === "string" && doc.downURL.trim() ? doc.downURL.trim() : "";
  if (downURL.startsWith("http://")) downURL = "https://" + downURL.slice("http://".length);
  downURL = downURL.replace(/\/+$/, "");

  const dlFarm = doc?.dlFarm != null ? String(doc.dlFarm).trim() : "";
  const dlPort = doc?.dlPort != null ? String(doc.dlPort).trim() : "";
  const sid = doc?.sid != null ? String(doc.sid).trim() : "";
  const numPagesRaw = Number(doc?.numPages || 1);
  const numPages = Number.isFinite(numPagesRaw) && numPagesRaw >= 1 ? Math.floor(numPagesRaw) : 1;

  const rows: SlimRow[] = [];
  for (const it of rawRows) {
    if (Array.isArray(it)) {
      if (it.length < 12) continue;
      const hash = String(it[0] || "").trim();
      const fn = String(it[10] || "").trim();
      const ext = String(it[11] || "").trim();
      if (!hash || !ext || fn.trimStart().startsWith("._")) continue;
      rows.push({
        hash,
        itemId: "",
        fn,
        displayFn: fn,
        ext,
        sig: it.length > 19 && it[19] ? String(it[19]) : "",
        size: parseByteSize(it[4]),
        subject: String(it[6] || ""),
        poster: String(it[7] || ""),
        posted: it[8] ?? null,
        durRaw: it.length > 14 ? it[14] : null,
        fullres: "",
        passwd: false,
        virus: false,
        ftype: "VIDEO",
        alangs: [],
        slangs: [],
        vcodec: "",
        acodec: "",
        bps: 0,
      });
    } else if (it && typeof it === "object") {
      const obj = it as Record<string, unknown>;
      const hash = String(obj.hash ?? obj["0"] ?? obj.id ?? "").trim();
      const itemId = obj.id != null ? String(obj.id).trim() : "";
      const fnRaw = String(obj.filename ?? obj.fn ?? obj["10"] ?? "").trim();
      const displayFn = String(obj.fn ?? obj.filename ?? "").trim();
      const ext = String(obj.ext ?? obj.extension ?? obj["11"] ?? "").trim();
      const fn = fnRaw || displayFn;
      if (!hash || !ext || fn.trimStart().startsWith("._")) continue;

      const sizeBytes = parseByteSize(obj.rawSize) || parseByteSize(obj["4"]) || parseByteSize(obj.size);

      let fullres = String(obj.fullres ?? obj.resolution ?? "").trim();
      if (!fullres) {
        const yres = Number(obj.yres ?? obj.height ?? 0);
        if (Number.isFinite(yres) && yres > 0) fullres = `${Math.floor(yres)}p`;
      }

      const bpsNum = Number(obj.bps ?? 0);

      rows.push({
        hash,
        itemId,
        fn,
        displayFn,
        ext,
        sig: String(obj.sig ?? obj["19"] ?? "").trim(),
        size: sizeBytes,
        subject: String(obj.subject ?? obj["6"] ?? ""),
        poster: String(obj.poster ?? obj["7"] ?? ""),
        posted: obj.timestamp ?? obj.ts ?? obj.dtime ?? obj.date ?? obj["12"] ?? null,
        durRaw: obj.runtime ?? obj["14"] ?? obj.duration ?? obj.len ?? null,
        fullres,
        passwd: Boolean(obj.passwd || obj.password),
        virus: Boolean(obj.virus),
        ftype: String(obj.type ?? obj.file_type ?? "").toUpperCase(),
        alangs: toStringArray(obj.audio_tracks ?? obj.alangs ?? obj.alang ?? obj.language),
        slangs: toStringArray(obj.subtitle_tracks ?? obj.slangs ?? obj.slang ?? obj.subs),
        vcodec: String(obj.vcodec ?? obj.video_codec ?? "").trim(),
        acodec: String(obj.acodec ?? obj.audio_codec ?? "").trim(),
        bps: Number.isFinite(bpsNum) && bpsNum > 0 ? Math.floor(bpsNum) : 0,
      });
    }
  }
  return { downURL, dlFarm, dlPort, sid, numPages, rows };
}

function searchCacheKey(query: string, settings: EasynewsSettings, page = 1): string {
  return "sc5:" + fnv1aHex([
    query.toLowerCase(),
    "3.0",
    settings.advancedSearch ? "1" : "0",
    settings.sortOrder,
    String(page),
  ].join("|"));
}

function readCachedSearch(key: string): SearchPayload | null {
  try {
    const raw = ether.kv.get(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SearchPayload;
    if (parsed && Array.isArray(parsed.rows) && Date.now() - Number(parsed.ts || 0) < SEARCH_CACHE_TTL_MS) {
      return parsed;
    }
  } catch {
    // Cache miss.
  }
  return null;
}

function writeCachedSearch(key: string, payload: SearchPayload): void {
  try {
    const slim: SearchPayload = {
      downURL: payload.downURL,
      dlFarm: payload.dlFarm,
      dlPort: payload.dlPort,
      sid: payload.sid,
      numPages: payload.numPages,
      rows: payload.rows.slice(0, 150),
      ts: Date.now(),
    };
    ether.kv.put(key, JSON.stringify(slim));
  } catch {
    // Ignore KV quota errors on cache write.
  }
}

function fetchEasynewsQueries(
  queries: string[],
  settings: EasynewsSettings,
  auth: string,
  perPage: number,
  timeoutMs: number,
  bypassCache = false,
): Array<{ query: string; payload: SearchPayload }> {
  const out: Array<{ query: string; payload: SearchPayload }> = [];
  const toFetch: Array<{ query: string; key: string; url: string }> = [];

  for (const query of queries) {
    const key = searchCacheKey(query, settings, 1);
    const cached = bypassCache ? null : readCachedSearch(key);
    if (cached) {
      out.push({ query, payload: cached });
    } else {
      toFetch.push({ query, key, url: buildSearchUrl(query, settings, perPage, "VIDEO", 1) });
    }
  }

  const headers = { Authorization: auth, "User-Agent": USER_AGENT, Accept: "application/json, */*;q=0.9" };

  if (toFetch.length === 1) {
    const item = toFetch[0];
    const resp = ether.http.fetch({ method: "GET", url: item.url, headers, timeoutMs });
    if (resp.status === 401 || resp.status === 403) {
      throw { status: 502, code: "auth", message: "Easynews rejected the configured username or password." };
    }
    if (resp.status === 429) {
      throw { status: 429, code: "rate_limited", message: "Easynews is rate limiting search requests.", retryAfterSeconds: 30 };
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw { status: 502, code: "upstream_unavailable", message: `Easynews returned HTTP ${resp.status}.` };
    }
    const parsed = parseEasynewsJson(resp.body || "");
    writeCachedSearch(item.key, parsed);
    out.push({ query: item.query, payload: parsed });
  } else if (toFetch.length > 1) {
    const reqs = toFetch.map((item) => ({ method: "GET", url: item.url, headers, timeoutMs }));
    const batch = ether.http.fetchMany(reqs, { concurrency: Math.min(4, reqs.length) });
    let authErr = false;
    let rateLimited = false;
    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i];
      if (entry.error || !entry.response) continue;
      const resp = entry.response;
      if (resp.status === 401 || resp.status === 403) {
        authErr = true;
        continue;
      }
      if (resp.status === 429) {
        rateLimited = true;
        continue;
      }
      if (resp.status >= 200 && resp.status < 300 && resp.body) {
        try {
          const parsed = parseEasynewsJson(resp.body);
          writeCachedSearch(toFetch[i].key, parsed);
          out.push({ query: toFetch[i].query, payload: parsed });
        } catch {
          // Ignore single malformed fan-out entry.
        }
      }
    }
    if (out.length === 0) {
      if (authErr) throw { status: 502, code: "auth", message: "Easynews rejected the configured username or password." };
      if (rateLimited) throw { status: 429, code: "rate_limited", message: "Easynews is rate limiting search requests.", retryAfterSeconds: 30 };
    }
  }

  if (settings.maxPages > 1 && out.length > 0) {
    const extraReqs: Array<{ query: string; key: string; url: string }> = [];
    for (const item of out) {
      if (item.payload.rows.length === 0 || item.payload.numPages <= 1) continue;
      const wanted = Math.min(settings.maxPages, item.payload.numPages);
      for (let p = 2; p <= wanted; p++) {
        const key = searchCacheKey(item.query, settings, p);
        const cached = bypassCache ? null : readCachedSearch(key);
        if (cached) {
          out.push({ query: item.query, payload: cached });
        } else if (extraReqs.length < MAX_EXTRA_PAGE_FETCHES) {
          extraReqs.push({ query: item.query, key, url: buildSearchUrl(item.query, settings, perPage, "VIDEO", p) });
        }
      }
    }
    if (extraReqs.length > 0) {
      const pageTimeout = Math.max(1500, Math.min(timeoutMs, callBudgetTimeoutMs(6000)));
      const batch = ether.http.fetchMany(
        extraReqs.map((r) => ({ method: "GET", url: r.url, headers, timeoutMs: pageTimeout })),
        { concurrency: Math.min(4, extraReqs.length) },
      );
      for (let i = 0; i < batch.length; i++) {
        const resp = batch[i]?.response;
        if (resp && resp.status >= 200 && resp.status < 300 && resp.body) {
          try {
            const parsed = parseEasynewsJson(resp.body);
            writeCachedSearch(extraReqs[i].key, parsed);
            out.push({ query: extraReqs[i].query, payload: parsed });
          } catch {
            // Ignore malformed extra page.
          }
        }
      }
    }
  }

  return out;
}

// ── Filtering & Release Parsing ──────────────────────────────────────────────

function tokenize(text: string): string[] {
  if (!text) return [];
  const norm = text.toLowerCase().replace(/['’`]/g, "").replace(/[^\w]+/g, " ");
  return norm.split(/\s+/).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function isTokenSubset(tokenSet: Set<string>, titleTokens: Set<string>): boolean {
  if (titleTokens.size === 0) return false;
  for (const qTok of tokenSet) {
    if (titleTokens.has(qTok)) continue;
    if (/^s\d{1,2}$/.test(qTok)) {
      let matchedSeason = false;
      for (const tTok of titleTokens) {
        if (tTok.startsWith(qTok) && /^s\d{1,2}e\d{1,4}/.test(tTok)) {
          matchedSeason = true;
          break;
        }
      }
      if (matchedSeason) continue;
    }
    return false;
  }
  return true;
}

function parseDurationSeconds(raw: unknown): number | undefined {
  if (raw == null) return undefined;
  if (typeof raw === "number") return raw > 0 ? Math.floor(raw) : undefined;
  const text = String(raw).trim().toLowerCase();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text);
  let total = 0;
  let matched = false;
  for (const [label, mult] of [["h", 3600], ["m", 60], ["s", 1]] as const) {
    const re = new RegExp(`(\\d+)\\s*${label}`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      total += Number(m[1]) * mult;
      matched = true;
    }
  }
  if (matched) return total;
  if (text.includes(":")) {
    const pieces = text.split(":").map((p) => Number(p));
    if (pieces.some((n) => !Number.isFinite(n))) return undefined;
    if (pieces.length === 3) return pieces[0] * 3600 + pieces[1] * 60 + pieces[2];
    if (pieces.length === 2) return pieces[0] * 60 + pieces[1];
  }
  return undefined;
}

function extractQuality(...texts: string[]): string {
  for (const text of texts) {
    if (!text) continue;
    const low = text.toLowerCase();
    if (low.includes("4k")) return "2160p";
    const m = QUALITY_RE.exec(low);
    if (m) return m[1] + (m[2] || "p").toLowerCase();
    if (low.includes("uhd")) return "2160p";
    if (low.includes("fhd")) return "1080p";
  }
  return "";
}

type ReleaseMarkers = {
  season?: number;
  episode?: number;
  episodes?: number[];
  year?: number;
  quality?: string;
};

function extractReleaseMarkers(text: string, qualityHint = ""): ReleaseMarkers {
  const info: ReleaseMarkers = {};
  if (!text) return info;

  const rm = RANGE_EP_RE.exec(text) || RANGE_X_RE.exec(text);
  if (rm) {
    const season = Number(rm[1]);
    const start = Number(rm[2]);
    const end = Number(rm[3]);
    if (start < end && end - start <= 24) {
      info.season = season;
      info.episode = start;
      info.episodes = [];
      for (let e = start; e <= end; e++) info.episodes.push(e);
    }
  }

  if (info.season === undefined) {
    const sm = SEASON_EP_RE.exec(text);
    if (sm) {
      const sStr = sm[1] || sm[3] || sm[5];
      const eStr = sm[2] || sm[4] || sm[6];
      if (sStr) info.season = Number(sStr);
      if (eStr) info.episode = Number(eStr);
    } else {
      const sOnly = /\b(?:s|season|seizoen|saison|staffel|temporada|series)[\s._-]*(\d{1,2})\b/i.exec(text);
      if (sOnly) info.season = Number(sOnly[1]);
    }
  }

  const ym = YEAR_RE.exec(text);
  if (ym) info.year = Number(ym[1]);
  const qVal = qualityHint || extractQuality(text);
  if (qVal) info.quality = qVal;
  return info;
}

function sanitizeTitle(title: string): string {
  if (!title) return "";
  let res = mapChars(title, { "ä": "ae", "ö": "oe", "ü": "ue", "ß": "ss", "Ä": "Ae", "Ö": "Oe", "Ü": "Ue" });
  res = res.replace(/&/g, "and");
  res = res.replace(/[.\-_:\s]+/g, " ");
  res = res.replace(/[\[\](){}]/g, " ");
  res = res.replace(/[^\w\s\u00C0-\u00FF]/g, "");
  return res.toLowerCase().trim();
}

function parseTorrentTitle(title: string): { title: string; year?: number } {
  const dotIdx = title.lastIndexOf(".");
  const name = dotIdx > 0 ? title.slice(0, dotIdx) : title;
  const ym = YEAR_RE.exec(name);
  const year = ym ? Number(ym[1]) : undefined;
  const rm = /\b(2160p|1440p|1080p|720p|480p|360p|4k|uhd|fhd|hd)\b/i.exec(name);
  const sem = SEASON_EP_RE.exec(name) || /\bS(\d{1,2})\b/i.exec(name);

  const kwPatterns = [
    /\bbluray\b/i, /\bweb-?dl\b/i, /\bwebrip\b/i, /\bbrrip\b/i, /\bdvdrip\b/i,
    /\bhdr(?:10)?\b/i, /\bdv\b/i, /\bhevc\b/i, /\bx264\b/i, /\bx265\b/i, /\bh264\b/i,
    /\bh265\b/i, /\bremux\b/i, /\bmulti\b/i, /\bdual-?audio\b/i, /\bsubbed\b/i,
    /\bdts(?:-hd)?\b/i, /\batmos\b/i, /\bdd5\b/i, /\bac3\b/i,
  ];

  let earliest = name.length;
  if (ym) earliest = Math.min(earliest, ym.index);
  if (rm) earliest = Math.min(earliest, rm.index);
  if (sem) earliest = Math.min(earliest, sem.index);
  for (const kp of kwPatterns) {
    const km = kp.exec(name);
    if (km) earliest = Math.min(earliest, km.index);
  }

  let clean = name.slice(0, earliest).replace(/^[\s.\-_()[\]{}]+|[\s.\-_()[\]{}]+$/g, "");
  if (!clean) clean = name;
  return { title: clean, year };
}

function matchesTitle(title: string, query: string, strict: boolean): boolean {
  if (!query) return true;
  const sQuery = sanitizeTitle(query);
  const sTitle = sanitizeTitle(title);
  // Match complete episode markers before the season-only fallback, so S01E01
  // is never treated as a bare S01 marker when extracting the series title.
  const sePat = /\bs\d+\s*e\s*\d+\b|\b\d{1,2}\s*x\s*\d{1,3}\b|\bseason\s*\d+|\bep(?:isode)?\s*\d+|\bs\d+\b/i;
  const mainQuery = sQuery.split(sePat)[0].trim();

  if (strict) {
    if (sePat.test(sQuery)) {
      if (sTitle === mainQuery) return true;
      const seMatch = sePat.exec(sTitle);
      if (!seMatch) return false;
      const titleBeforeSe = sTitle.slice(0, seMatch.index).trim();
      if (titleBeforeSe === mainQuery) return true;
      const titleNoYear = titleBeforeSe.replace(/\b(19[2-9]\d|20[0-2]\d)\b/g, "").replace(/\s+/g, " ").trim();
      if (titleNoYear === mainQuery) return true;
      const titleWords = titleNoYear.split(/\s+/).filter(Boolean);
      const queryWords = mainQuery.split(/\s+/).filter(Boolean);
      if (titleWords.length > queryWords.length) {
        const extra = titleWords.filter((w) => !queryWords.includes(w));
        if (!extra.every((w) => NOISE_WORDS.has(w))) return false;
      }
      if (titleWords.length < queryWords.length) return false;
      return queryWords.every((w, i) => titleWords[i] === w);
    }

    const parsed = parseTorrentTitle(title);
    if (!parsed.title) return false;
    const sParsed = sanitizeTitle(parsed.title);
    const qNoYear = sQuery.replace(/\b(19[2-9]\d|20[0-2]\d)\b/g, "").replace(/\s+/g, " ").trim();
    const pNoYear = sParsed.replace(/\b(19[2-9]\d|20[0-2]\d)\b/g, "").replace(/\s+/g, " ").trim();
    const qym = YEAR_RE.exec(sQuery);
    if (qym && parsed.year && String(parsed.year) !== qym[1]) return false;

    if (sParsed === sQuery || (pNoYear && pNoYear === qNoYear)) return true;

    const pWords = pNoYear.split(/\s+/).filter(Boolean);
    const qWords = (qNoYear || sQuery).split(/\s+/).filter(Boolean);
    if (pWords.length === 0 || qWords.length === 0) return false;

    const sigP = pWords.filter((w) => !STOPWORDS.has(w));
    const sigQ = qWords.filter((w) => !STOPWORDS.has(w));
    const cmpP = sigP.length > 0 && sigQ.length > 0 ? sigP : pWords;
    const cmpQ = sigP.length > 0 && sigQ.length > 0 ? sigQ : qWords;

    const extra = cmpP.filter((w) => !cmpQ.includes(w));
    if (extra.length > 0 && !extra.every((w) => NOISE_WORDS.has(w))) {
      return false;
    }
    return cmpQ.every((w) => cmpP.includes(w));
  }

  const seLoose = sePat.exec(sQuery);
  if (seLoose) {
    if (!sTitle.includes(seLoose[0].toLowerCase())) return false;
    const nameWords = sQuery.replace(sePat, " ").split(/\s+/).filter((w) => w.length > 2);
    if (nameWords.length === 0) return true;
    const matched = nameWords.filter((w) => sTitle.includes(w)).length;
    return matched / nameWords.length >= 0.7;
  }

  const queryWords = sQuery.split(/\s+/).filter(Boolean);
  const sigWords = queryWords.filter((w) => w.length > 2);
  if (queryWords.length > 1 && sigWords.length > 0) {
    const matched = sigWords.filter((w) => sTitle.includes(w)).length;
    return matched / sigWords.length >= 0.7;
  }
  return sigWords.every((w) => sTitle.includes(w));
}

function normalizeDisplayTitle(row: SlimRow): string {
  if (row.displayFn) {
    const cleaned = row.displayFn.trim();
    if (cleaned) {
      const sanitized = cleaned.replace(/ - /g, "-").split(/\s+/).filter(Boolean).join(".");
      const ext = row.ext.startsWith(".") ? row.ext : row.ext ? "." + row.ext : "";
      return ext && !sanitized.toLowerCase().endsWith(ext.toLowerCase()) ? sanitized + ext : sanitized;
    }
  }
  const fallback = row.subject || `${row.fn}${row.ext}`;
  const matches = fallback.match(/\(([^()]*)\)/g);
  if (matches && matches.length > 0) {
    for (let i = matches.length - 1; i >= 0; i--) {
      const inner = matches[i].slice(1, -1).trim();
      if (inner) return inner;
    }
  }
  return fallback;
}

function canonLangSet(codes: string[]): Set<string> {
  const out = new Set<string>();
  for (const c of codes) {
    const low = (c || "").trim().toLowerCase();
    if (low) out.add(LANG_CANON[low] || low);
  }
  return out;
}

function mapLanguagesIso1(langs: string[]): string[] {
  const out: string[] = [];
  for (const raw of langs) {
    const low = raw.trim().toLowerCase();
    if (!low) continue;
    const iso = LANG_ISO1[low] || (low.length === 2 ? low : "");
    if (iso && !out.includes(iso)) out.push(iso);
  }
  return out;
}

function coerceEpoch(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (/^\d+$/.test(t)) return Number(t);
    const ms = Date.parse(t);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return 0;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u++;
  }
  return u === 0 ? `${Math.round(val)} B` : `${val.toFixed(1)} ${units[u]}`;
}

function formatBitrateMbps(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "";
  return `${(bps / 1_000_000).toFixed(2)} Mbps`;
}

function formatDurationHms(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

type MappedCandidate = {
  hash: string;
  itemId: string;
  title: string;
  size: number;
  durationSec?: number;
  postedEpoch: number;
  quality: string;
  languages: string[];
  subtitles: string[];
  vcodec: string;
  acodec: string;
  bitrate: string;
  downURL: string;
  dlFarm: string;
  dlPort: string;
  sid: string;
  fn: string;
  ext: string;
  sig: string;
};

function sortCandidates(candidates: MappedCandidate[], sortOrder: EasynewsSettings["sortOrder"]): MappedCandidate[] {
  if (sortOrder === "size") {
    candidates.sort((a, b) => b.size - a.size);
  } else if (sortOrder === "newest") {
    candidates.sort((a, b) => b.postedEpoch - a.postedEpoch || b.size - a.size);
  }
  return candidates;
}

function filterAndMapPayloads(
  payloads: SearchPayload[],
  settings: EasynewsSettings,
  queryMeta: ReleaseMarkers,
  queryTokens: Set<string>,
  strictPhrase: string,
): MappedCandidate[] {
  const minBytes = settings.minSizeMb * 1024 * 1024;
  let customExclude: RegExp | null = null;
  if (settings.excludeRegex) {
    try {
      customExclude = new RegExp(settings.excludeRegex, "i");
    } catch {
      customExclude = null;
    }
  }
  const wantSubs = settings.requireSubs
    ? canonLangSet(settings.requireSubs.split(",").map((s) => s.trim()).filter(Boolean))
    : null;

  const byHash = new Map<string, MappedCandidate>();

  for (const payload of payloads) {
    for (const row of payload.rows) {
      const extLower = row.ext.startsWith(".") ? row.ext.toLowerCase() : "." + row.ext.toLowerCase();
      if (!VIDEO_EXTS.has(extLower)) continue;
      if (row.virus) continue;
      if (row.passwd && !settings.allowPassworded) continue;
      if (row.ftype && row.ftype !== "VIDEO") continue;
      if (minBytes > 0 && row.size > 0 && row.size < minBytes) continue;

      const durSec = parseDurationSeconds(row.durRaw);
      if (settings.minDurationSec > 0 && durSec !== undefined && durSec < settings.minDurationSec) continue;

      const fnLower = row.fn.toLowerCase();
      const subjLower = row.subject.toLowerCase();
      if ((fnLower.includes("sample") || subjLower.includes("sample")) && !queryTokens.has("sample")) continue;

      const title = normalizeDisplayTitle(row);
      const quality = extractQuality(title, row.fullres);
      const titleMeta = extractReleaseMarkers(title, quality);

      if (settings.discardLowQuality) {
        const tm = TRASH_REJECTION_RE.exec(title);
        if (tm) {
          const word = tm[0].toLowerCase();
          let searched = false;
          for (const t of queryTokens) {
            if (t.includes(word) || word.includes(t)) {
              searched = true;
              break;
            }
          }
          if (!searched) continue;
        }
      }

      if (customExclude) {
        const cm = customExclude.exec(title);
        if (cm) {
          const word = cm[0].toLowerCase();
          let searched = false;
          for (const t of queryTokens) {
            if (t.includes(word) || word.includes(t)) {
              searched = true;
              break;
            }
          }
          if (!searched) continue;
        }
      }

      if (settings.strictMatch && !matchesTitle(title, strictPhrase, true)) continue;

      if (queryMeta.year && titleMeta.year && queryMeta.year !== titleMeta.year) continue;
      if (queryMeta.season !== undefined && titleMeta.season !== undefined && queryMeta.season !== titleMeta.season) continue;
      if (queryMeta.episode !== undefined && titleMeta.episode !== undefined && queryMeta.episode !== titleMeta.episode) {
        if (!titleMeta.episodes || !titleMeta.episodes.includes(queryMeta.episode)) continue;
      }

      if (queryTokens.size > 0) {
        const titleToks = new Set(tokenize(title));
        if (!isTokenSubset(queryTokens, titleToks)) continue;
      }

      if (wantSubs && wantSubs.size > 0) {
        const rowSubs = canonLangSet(row.slangs);
        let okSub = false;
        for (const w of wantSubs) {
          if (rowSubs.has(w)) {
            okSub = true;
            break;
          }
        }
        if (!okSub) continue;
      }

      const postedEpoch = coerceEpoch(row.posted);
      const candidate: MappedCandidate = {
        hash: row.hash,
        itemId: row.itemId,
        title,
        size: row.size,
        durationSec: durSec,
        postedEpoch,
        quality: quality || titleMeta.quality || "",
        languages: mapLanguagesIso1(row.alangs),
        subtitles: mapLanguagesIso1(row.slangs),
        vcodec: row.vcodec,
        acodec: row.acodec,
        bitrate: formatBitrateMbps(row.bps),
        downURL: payload.downURL,
        dlFarm: payload.dlFarm,
        dlPort: payload.dlPort,
        sid: payload.sid,
        fn: row.fn,
        ext: row.ext.startsWith(".") ? row.ext : "." + row.ext,
        sig: row.sig,
      };

      const existing = byHash.get(row.hash);
      if (!existing) {
        byHash.set(row.hash, candidate);
      } else if ((settings.dedupKeepNewest || settings.sortOrder === "newest") && candidate.postedEpoch > existing.postedEpoch) {
        byHash.set(row.hash, candidate);
      }
    }
  }

  return sortCandidates(Array.from(byHash.values()), settings.sortOrder);
}

// ── Batch KV Storage for /ether/open/{id} ─────────────────────────────────────

type OpenTarget = {
  downURL: string;
  dlFarm: string;
  dlPort: string;
  sid: string;
  hash: string;
  itemId: string;
  fn: string;
  ext: string;
  sig: string;
};

function storeBatchTargets(batchKey: string, items: MappedCandidate[]): void {
  const map: Record<string, OpenTarget> = {};
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    map[String(i)] = {
      downURL: it.downURL,
      dlFarm: it.dlFarm,
      dlPort: it.dlPort,
      sid: it.sid,
      hash: it.hash,
      itemId: it.itemId,
      fn: it.fn,
      ext: it.ext,
      sig: it.sig,
    };
  }
  try {
    const keys = ether.kv.list("b:");
    if (Array.isArray(keys) && keys.length >= MAX_BATCH_ENTRIES) {
      for (const k of keys.slice(0, keys.length - MAX_BATCH_ENTRIES + 1)) {
        if (k !== "b:" + batchKey) {
          try {
            ether.kv.delete(k);
          } catch {
            // Ignore.
          }
        }
      }
    }
    ether.kv.put("b:" + batchKey, JSON.stringify(map));
  } catch {
    // Non-fatal.
  }
}

function buildDownloadUrl(t: OpenTarget): string {
  const idPart = t.itemId && t.itemId !== t.hash && !t.hash.endsWith(t.itemId) ? t.itemId : "";
  const hashWithId = `${t.hash}${idPart}${t.ext}`;
  const namePart = `${t.fn || t.hash}${t.ext}`;
  const filePart = `${encodeURIComponent(hashWithId)}/${encodeURIComponent(namePart)}`;

  const qp: string[] = [];
  if (t.sid) qp.push(`sid=${encodeURIComponent(t.sid)}`);
  if (t.sig) qp.push(`sig=${encodeURIComponent(t.sig)}`);
  const qs = qp.length > 0 ? `?${qp.join("&")}` : "";

  if (t.dlFarm && t.dlPort) {
    const base = (t.downURL || `${EASYNEWS_BASE}/dl`).replace(/\/+$/, "");
    return `${base}/${encodeURIComponent(t.dlFarm)}/${encodeURIComponent(t.dlPort)}/${filePart}${qs}`;
  }
  if (idPart && t.sid && t.sig) {
    return `${EASYNEWS_BASE}/dl/auto/443/${filePart}${qs}`;
  }
  const base = (t.downURL || `${EASYNEWS_BASE}/dl`).replace(/\/+$/, "");
  return `${base}/${filePart}${qs}`;
}

// ── Route Handlers ────────────────────────────────────────────────────────────

function handleConfigure(req: Request) {
  let raw: Record<string, unknown> = {};
  if (typeof req.body === "string" && req.body.trim()) {
    try {
      raw = JSON.parse(req.body);
    } catch {
      raw = {};
    }
  } else if (req.body && typeof req.body === "object") {
    raw = req.body as Record<string, unknown>;
  }
  const errors: Record<string, string> = {};
  if (raw.minSizeMb !== undefined && (Number.isNaN(Number(raw.minSizeMb)) || Number(raw.minSizeMb) < 0)) {
    errors["/minSizeMb"] = "Enter a non-negative megabyte limit.";
  }
  if (raw.minDurationSec !== undefined && (Number.isNaN(Number(raw.minDurationSec)) || Number(raw.minDurationSec) < 0)) {
    errors["/minDurationSec"] = "Enter a non-negative duration in seconds.";
  }
  if (raw.maxPages !== undefined) {
    const mp = Number(raw.maxPages);
    if (!Number.isFinite(mp) || mp < 1 || mp > 3) {
      errors["/maxPages"] = "Choose between 1 and 3 result pages.";
    }
  }
  if (raw.maxResults !== undefined) {
    const mr = Number(raw.maxResults);
    if (!Number.isFinite(mr) || mr < 1 || mr > 100) {
      errors["/maxResults"] = "Choose a limit between 1 and 100.";
    }
  }
  if (typeof raw.excludeRegex === "string" && raw.excludeRegex.trim() !== "") {
    try {
      new RegExp(raw.excludeRegex.trim(), "i");
    } catch {
      errors["/excludeRegex"] = "Enter a valid regular expression.";
    }
  }
  if (typeof raw.customTitles === "string") {
    const ct = raw.customTitles.trim();
    if (ct.startsWith("{") || ct.startsWith("[")) {
      try {
        const parsed = JSON.parse(ct);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          errors["/customTitles"] = "Enter a JSON object or semicolon-separated Title => Alias pairs.";
        }
      } catch {
        errors["/customTitles"] = "Enter valid JSON or semicolon-separated Title => Alias pairs.";
      }
    }
  }
  return { status: 200, body: { errors } };
}

function handleHealth() {
  const settings = readSettings();
  const password = readPassword();
  if (!settings.username || !password) {
    return {
      status: 200,
      body: {
        status: "attention",
        reason: "Enter your Easynews username and password in plugin settings.",
      },
    };
  }
  return { status: 200, body: { status: "ok", reason: "" } };
}

type FallbackEntry = {
  rawPhrase: string;
  outbound: string;
};

function collectFallbackEntries(
  rawQuery: string,
  titlePart: string,
  suffix: string,
  settings: EasynewsSettings,
  seenOutbound: Set<string>,
): FallbackEntry[] {
  const entries: FallbackEntry[] = [];
  const pushCandidate = (candTitle: string, isAlt: boolean) => {
    if (entries.length >= MAX_FALLBACK_QUERIES) return;
    const rawPhrase = (candTitle + suffix).trim();
    const outbound = isAlt
      ? buildOutboundQuery(candTitle, suffix, settings)
      : (() => {
          const cleaned = sanitizeOutboundQuery(rawPhrase);
          return settings.stripStopwords ? stripStopwordsFromQuery(cleaned) : cleaned;
        })();
    if (!outbound || seenOutbound.has(outbound)) return;
    seenOutbound.add(outbound);
    entries.push({ rawPhrase, outbound });
  };

  if (settings.stripStopwords) {
    const fullPhrase = (titlePart + suffix).trim();
    const unstrippedFull = sanitizeOutboundQuery(fullPhrase);
    if (unstrippedFull && !seenOutbound.has(unstrippedFull) && entries.length < MAX_FALLBACK_QUERIES) {
      seenOutbound.add(unstrippedFull);
      entries.push({ rawPhrase: fullPhrase, outbound: unstrippedFull });
    }
  }

  if (/^(19|20)\d{2}$/.test(suffix.trim())) {
    const noYearStripped = buildOutboundQuery(titlePart, "", settings);
    if (noYearStripped && !seenOutbound.has(noYearStripped) && entries.length < MAX_FALLBACK_QUERIES) {
      seenOutbound.add(noYearStripped);
      entries.push({ rawPhrase: titlePart, outbound: noYearStripped });
    }
    const noYearUnstripped = sanitizeOutboundQuery(titlePart);
    if (noYearUnstripped && !seenOutbound.has(noYearUnstripped) && entries.length < MAX_FALLBACK_QUERIES) {
      seenOutbound.add(noYearUnstripped);
      entries.push({ rawPhrase: titlePart, outbound: noYearUnstripped });
    }
  }

  for (const v of spellingVariants(titlePart)) {
    pushCandidate(v, false);
  }
  for (const alt of alternativeTitles(titlePart, settings.customTitles)) {
    pushCandidate(alt, true);
  }
  if (!entries.length && titlePart !== rawQuery) {
    for (const alt of alternativeTitles(rawQuery, settings.customTitles)) {
      pushCandidate(alt, true);
    }
  }
  return entries;
}

function runFallbackEntries(
  entries: FallbackEntry[],
  settings: EasynewsSettings,
  filterSettings: EasynewsSettings,
  overrideMeta: ReleaseMarkers | null,
  auth: string,
  perPage: number,
  bypassCache: boolean,
): { rawCount: number; candidates: MappedCandidate[] } {
  if (entries.length === 0) return { rawCount: 0, candidates: [] };
  const fbSettings = { ...settings, maxPages: 1 };
  const fetched = fetchEasynewsQueries(
    entries.map((e) => e.outbound),
    fbSettings,
    auth,
    Math.min(perPage, 100),
    callBudgetTimeoutMs(6000),
    bypassCache,
  );
  const byQuery = new Map<string, SearchPayload[]>();
  let rawCount = 0;
  for (const item of fetched) {
    rawCount += item.payload.rows.length;
    const arr = byQuery.get(item.query) || [];
    arr.push(item.payload);
    byQuery.set(item.query, arr);
  }

  const merged = new Map<string, MappedCandidate>();
  for (const entry of entries) {
    const payloads = byQuery.get(entry.outbound);
    if (!payloads || payloads.length === 0) continue;
    const fbTokens = new Set(tokenize(entry.rawPhrase));
    const fbMeta = extractReleaseMarkers(entry.rawPhrase);
    if (overrideMeta) {
      if (overrideMeta.year) fbMeta.year = overrideMeta.year;
      if (overrideMeta.season !== undefined) fbMeta.season = overrideMeta.season;
      if (overrideMeta.episode !== undefined) fbMeta.episode = overrideMeta.episode;
    }
    const cands = filterAndMapPayloads(payloads, filterSettings, fbMeta, fbTokens, entry.rawPhrase);
    for (const c of cands) {
      const existing = merged.get(c.hash);
      if (!existing || ((settings.dedupKeepNewest || settings.sortOrder === "newest") && c.postedEpoch > existing.postedEpoch)) {
        merged.set(c.hash, c);
      }
    }
  }
  return { rawCount, candidates: sortCandidates(Array.from(merged.values()), settings.sortOrder) };
}

function runQueryPipeline(
  rawQuery: string,
  settings: EasynewsSettings,
  auth: string,
  perPage: number,
  bypassFilters: boolean,
  bypassCache: boolean,
) {
  const t0 = Date.now();
  const queryTokens = bypassFilters ? new Set<string>() : new Set(tokenize(rawQuery));
  const queryMeta = bypassFilters ? {} : extractReleaseMarkers(rawQuery);

  const qOut = buildOutboundQuery(rawQuery, "", settings);

  const queriesToRun = [qOut];
  if (settings.extraTerms) {
    for (const term of settings.extraTerms.split(",").map((s) => s.trim()).filter(Boolean)) {
      const extraQ = `${qOut} ${term}`;
      if (!queriesToRun.includes(extraQ)) queriesToRun.push(extraQ);
    }
  }

  const filterSettings: EasynewsSettings = bypassFilters
    ? {
        ...settings,
        minSizeMb: 0,
        minDurationSec: 0,
        discardLowQuality: false,
        allowPassworded: true,
        strictMatch: false,
        requireSubs: "",
        excludeRegex: "",
      }
    : settings;

  const fetched = fetchEasynewsQueries(queriesToRun, settings, auth, perPage, callBudgetTimeoutMs(10000), bypassCache);
  let rawCount = 0;
  const payloads: SearchPayload[] = [];
  for (const f of fetched) {
    rawCount += f.payload.rows.length;
    payloads.push(f.payload);
  }
  let candidates = filterAndMapPayloads(payloads, filterSettings, queryMeta, queryTokens, rawQuery);
  let usedFallback = false;

  if (!bypassFilters && candidates.length === 0 && settings.fallbackSearch) {
    const tailMatch = TAIL_RE.exec(rawQuery);
    let titlePart = tailMatch ? rawQuery.slice(0, tailMatch.index).trim() : rawQuery;
    let suffix = tailMatch ? rawQuery.slice(tailMatch.index) : "";
    if (!suffix) {
      const ym = /\s+((?:19|20)\d{2})$/.exec(rawQuery);
      if (ym && rawQuery.slice(0, ym.index).trim()) {
        titlePart = rawQuery.slice(0, ym.index).trim();
        suffix = " " + ym[1];
      }
    }
    const fbEntries = collectFallbackEntries(rawQuery, titlePart, suffix, settings, new Set(queriesToRun));
    if (fbEntries.length > 0) {
      usedFallback = true;
      const fb = runFallbackEntries(fbEntries, settings, filterSettings, queryMeta, auth, perPage, bypassCache);
      rawCount += fb.rawCount;
      candidates = fb.candidates;
    }
    if (candidates.length === 0 && settings.advancedSearch) {
      usedFallback = true;
      const basicSettings: EasynewsSettings = { ...settings, advancedSearch: false, maxPages: 1 };
      const basicQueries = [qOut];
      const unstrippedFull = sanitizeOutboundQuery(rawQuery);
      if (unstrippedFull && !basicQueries.includes(unstrippedFull)) basicQueries.push(unstrippedFull);
      const basicFetched = fetchEasynewsQueries(basicQueries, basicSettings, auth, Math.min(perPage, 100), callBudgetTimeoutMs(6000), bypassCache);
      const basicPayloads: SearchPayload[] = [];
      for (const item of basicFetched) {
        rawCount += item.payload.rows.length;
        basicPayloads.push(item.payload);
      }
      candidates = filterAndMapPayloads(basicPayloads, filterSettings, queryMeta, queryTokens, rawQuery);
    }
  }

  return {
    outboundQuery: qOut,
    rawCount,
    candidates,
    usedFallback,
    durationMs: Date.now() - t0,
  };
}

function handleTest() {
  const settings = readSettings();
  const password = readPassword();
  if (!settings.username || !password) {
    return {
      status: 200,
      body: { ok: false, message: "Enter your Easynews username and password in plugin settings." },
    };
  }
  const auth = authHeader(settings.username, password);
  const headers = { Authorization: auth, "User-Agent": USER_AGENT, Accept: "application/json" };
  try {
    const r1 = ether.http.fetch({ method: "GET", url: `${EASYNEWS_BASE}/2.0/`, headers, timeoutMs: 8000 });
    if (r1.status === 401 || r1.status === 403) {
      return { status: 200, body: { ok: false, message: "Easynews rejected the username or password." } };
    }
    if (r1.status < 200 || r1.status >= 300) {
      return { status: 200, body: { ok: false, message: `Easynews answered HTTP ${r1.status}.` } };
    }
    const sampleQuery = "The Matrix 1999";
    const res = runQueryPipeline(sampleQuery, settings, auth, 25, false, true);
    const details: string[] = [
      `Sample query "${sampleQuery}": ${res.rawCount} Easynews hits, ${res.candidates.length} matched releases (${res.durationMs} ms).`,
    ];
    for (const c of res.candidates.slice(0, 3)) {
      const meta = [c.quality, formatBytes(c.size), formatDurationHms(c.durationSec)].filter(Boolean).join(" · ");
      details.push(meta ? `${c.title} (${meta})` : c.title);
    }
    return {
      status: 200,
      body: {
        ok: true,
        message: "Connected to Easynews search successfully.",
        details,
      },
    };
  } catch (e: unknown) {
    const err = e as { message?: string };
    const msg = typeof err?.message === "string" ? err.message : "Could not reach Easynews.";
    return { status: 200, body: { ok: false, message: msg } };
  }
}

function handleOpen(req: Request) {
  const rawId = safeDecode(req.path.slice("/ether/open/".length)).trim();
  const sep = rawId.indexOf("_");
  if (sep <= 0) {
    return { status: 404, body: { error: { code: "not_found", message: "Unknown stream identifier." } } };
  }
  const batchKey = rawId.slice(0, sep);
  const itemKey = rawId.slice(sep + 1);

  let target: OpenTarget | null = null;
  try {
    const raw = ether.kv.get("b:" + batchKey);
    if (raw) {
      const map = JSON.parse(raw) as Record<string, OpenTarget>;
      target = map[itemKey] || null;
    }
  } catch {
    target = null;
  }
  if (!target) {
    return { status: 404, body: { error: { code: "not_found", message: "Stream link expired; search again." } } };
  }

  const settings = readSettings();
  const password = readPassword();
  if (!settings.username || !password) {
    return { status: 401, body: { error: { code: "auth", message: "Easynews credentials are not configured." } } };
  }

  return {
    status: 200,
    body: {
      url: buildDownloadUrl(target),
      headers: {
        Authorization: authHeader(settings.username, password),
      },
    },
  };
}

function handleStream(req: Request) {
  const parsed = parseStreamRequest(req);
  if (!parsed) return { status: 200, body: { streams: [] } };

  const settings = readSettings();
  const password = readPassword();
  if (!settings.username || !password || !parsed.title) {
    return { status: 200, body: { streams: [] } };
  }
  if (parsed.isPack && settings.ignoreSeasonPacks) {
    return { status: 200, body: { streams: [] } };
  }

  const extraParts: string[] = [];
  if (parsed.mediaType === "movie") {
    if (parsed.year && !parsed.title.includes(String(parsed.year))) {
      extraParts.push(String(parsed.year));
    }
  } else {
    if (parsed.season !== undefined && parsed.episode !== undefined) {
      extraParts.push(`S${String(parsed.season).padStart(2, "0")}E${String(parsed.episode).padStart(2, "0")}`);
    } else if (parsed.season !== undefined) {
      extraParts.push(`S${String(parsed.season).padStart(2, "0")}`);
    }
    // Episode file names rarely carry the show's year, and Easynews and the
    // token filter both require every query word, so the main episode query
    // leaves the year out. A second query with the year runs alongside it
    // (below): Easynews returns only the largest files, and for short or
    // common titles the year is what narrows them to the right show.
    if (parsed.season === undefined && parsed.year && !parsed.title.includes(String(parsed.year))) {
      extraParts.push(String(parsed.year));
    }
  }

  const suffix = extraParts.length > 0 ? " " + extraParts.join(" ") : "";
  const rawQuery = (parsed.title + suffix).trim();
  const queryTokens = new Set(tokenize(rawQuery));
  const queryMeta = extractReleaseMarkers(rawQuery);
  if (parsed.year) queryMeta.year = parsed.year;
  if (parsed.season !== undefined) queryMeta.season = parsed.season;
  if (parsed.episode !== undefined) queryMeta.episode = parsed.episode;

  const qOut = buildOutboundQuery(parsed.title, suffix, settings);

  const queriesToRun = [qOut];
  if (
    parsed.mediaType === "series" &&
    parsed.season !== undefined &&
    parsed.year &&
    !parsed.title.includes(String(parsed.year))
  ) {
    const yearQ = buildOutboundQuery(parsed.title, `${suffix} ${parsed.year}`, settings);
    if (yearQ && !queriesToRun.includes(yearQ)) queriesToRun.push(yearQ);
  }
  if (settings.extraTerms) {
    for (const term of settings.extraTerms.split(",").map((s) => s.trim()).filter(Boolean)) {
      const extraQ = `${qOut} ${term}`;
      if (!queriesToRun.includes(extraQ)) queriesToRun.push(extraQ);
    }
  }

  const auth = authHeader(settings.username, password);
  const timeoutMs = callBudgetTimeoutMs(10000);

  let candidates: MappedCandidate[] = [];
  try {
    const fetched = fetchEasynewsQueries(queriesToRun, settings, auth, 250, timeoutMs);
    const payloads = fetched.map((f) => f.payload);
    candidates = filterAndMapPayloads(payloads, settings, queryMeta, queryTokens, rawQuery);

    if (candidates.length === 0 && settings.fallbackSearch) {
      const fbEntries = collectFallbackEntries(rawQuery, parsed.title, suffix, settings, new Set(queriesToRun));
      if (fbEntries.length > 0) {
        const fb = runFallbackEntries(fbEntries, settings, settings, queryMeta, auth, 100, false);
        candidates = fb.candidates;
      }
      if (candidates.length === 0 && settings.advancedSearch) {
        const basicSettings: EasynewsSettings = { ...settings, advancedSearch: false, maxPages: 1 };
        const basicQueries = [qOut];
        const unstrippedFull = sanitizeOutboundQuery(rawQuery);
        if (unstrippedFull && !basicQueries.includes(unstrippedFull)) basicQueries.push(unstrippedFull);
        const basicFetched = fetchEasynewsQueries(basicQueries, basicSettings, auth, 100, callBudgetTimeoutMs(6000), false);
        candidates = filterAndMapPayloads(basicFetched.map((f) => f.payload), settings, queryMeta, queryTokens, rawQuery);
      }
    }
  } catch (e: unknown) {
    const err = e as { status?: number; code?: string; message?: string; retryAfterSeconds?: number };
    if (err && err.code) {
      return {
        status: err.status || 502,
        body: {
          error: {
            code: err.code,
            message: err.message || "Easynews search failed.",
            ...(err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
          },
        },
      };
    }
    return {
      status: 502,
      body: { error: { code: "upstream_unavailable", message: "Easynews search failed." } },
    };
  }

  const capped = candidates.slice(0, settings.maxResults);
  if (capped.length === 0) return { status: 200, body: { streams: [] } };

  const batchKey = fnv1aHex(`${rawQuery}|${Date.now()}`);
  storeBatchTargets(batchKey, capped);

  const streams = capped.map((c, idx) => {
    const compactTitle = [c.quality, formatBytes(c.size)].filter(Boolean).join(" · ") || c.title;
    return {
      name: "Easynews",
      title: compactTitle,
      ether: {
        id: `${batchKey}_${idx}`,
        lazy: true,
        releaseName: c.title,
        ...(c.size > 0 ? { size: c.size } : {}),
        ...(c.languages.length > 0 ? { languages: c.languages } : {}),
      },
    };
  });

  return { status: 200, body: { streams } };
}

type SavedTestSearch = {
  query: string;
  outboundQuery: string;
  bypassFilters: boolean;
  rawCount: number;
  matchedCount: number;
  durationMs: number;
  usedFallback: boolean;
  error?: string;
  rows: Array<{
    id: string;
    release: string;
    quality: string;
    video: string;
    size: string;
    duration: string;
    languages: string;
    subs: string;
  }>;
};

function handleTestSearch(req: Request) {
  let body: Record<string, unknown> = {};
  if (typeof req.body === "string" && req.body.trim()) {
    try {
      body = JSON.parse(req.body);
    } catch {
      body = {};
    }
  } else if (req.body && typeof req.body === "object") {
    body = req.body as Record<string, unknown>;
  }
  const paramsObj = body.params && typeof body.params === "object"
    ? (body.params as Record<string, unknown>)
    : body;
  const values = paramsObj.values && typeof paramsObj.values === "object"
    ? (paramsObj.values as Record<string, unknown>)
    : paramsObj;

  const rawQuery = String(values.query || "").trim() || "The Matrix 1999";
  const bypassFilters = Boolean(values.bypassFilters);

  const settings = readSettings();
  const password = readPassword();
  if (!settings.username || !password) {
    return {
      status: 200,
      body: {
        toast: "Enter your Easynews username and password in plugin settings first.",
        refresh: true,
      },
    };
  }

  const auth = authHeader(settings.username, password);
  try {
    const res = runQueryPipeline(rawQuery, settings, auth, 250, bypassFilters, true);
    const saved: SavedTestSearch = {
      query: rawQuery,
      outboundQuery: res.outboundQuery,
      bypassFilters,
      rawCount: res.rawCount,
      matchedCount: res.candidates.length,
      durationMs: res.durationMs,
      usedFallback: res.usedFallback,
      rows: res.candidates.slice(0, 40).map((c, idx) => ({
        id: `${c.hash}_${idx}`,
        release: c.title,
        quality: c.quality || "SD",
        video: [c.vcodec, c.bitrate].filter(Boolean).join(" · ") || "-",
        size: formatBytes(c.size) || "-",
        duration: formatDurationHms(c.durationSec) || "-",
        languages: c.languages.length > 0 ? c.languages.join(", ").toUpperCase() : "-",
        subs: c.subtitles.length > 0 ? c.subtitles.join(", ").toUpperCase() : "-",
      })),
    };
    try {
      ether.kv.put("last_test_search", JSON.stringify(saved));
    } catch {
      // Non-fatal.
    }
    return {
      status: 200,
      body: {
        toast: `Found ${res.candidates.length} matches from ${res.rawCount} Easynews hits (${res.durationMs} ms).`,
        refresh: true,
      },
    };
  } catch (e: unknown) {
    const err = e as { message?: string };
    const msg = typeof err?.message === "string" ? err.message : "Easynews search failed.";
    const saved: SavedTestSearch = {
      query: rawQuery,
      outboundQuery: rawQuery,
      bypassFilters,
      rawCount: 0,
      matchedCount: 0,
      durationMs: 0,
      usedFallback: false,
      error: msg,
      rows: [],
    };
    try {
      ether.kv.put("last_test_search", JSON.stringify(saved));
    } catch {
      // Non-fatal.
    }
    return { status: 200, body: { toast: msg, refresh: true } };
  }
}

function handleOverview() {
  const settings = readSettings();
  const hasCreds = Boolean(settings.username && readPassword());
  const activeFilters = [
    settings.discardLowQuality ? "TRaSH filter" : "",
    settings.strictMatch ? "Strict match" : "",
    settings.stripStopwords ? "Strip stopwords" : "",
    settings.dedupKeepNewest ? "Keep newest dupes" : "",
    settings.ignoreSeasonPacks ? "Skip season packs" : "",
    settings.minSizeMb > 0 ? `Min ${settings.minSizeMb} MB` : "",
    settings.minDurationSec > 0 ? `Min ${settings.minDurationSec}s` : "",
    settings.maxPages > 1 ? `Up to ${settings.maxPages} pages` : "",
  ].filter(Boolean).join(", ") || "None";

  let last: SavedTestSearch | null = null;
  try {
    const raw = ether.kv.get("last_test_search");
    if (raw) last = JSON.parse(raw) as SavedTestSearch;
  } catch {
    last = null;
  }

  let searchSummary = "Enter a movie or episode query above and click Run search.";
  if (last) {
    if (last.error) {
      searchSummary = `Query "${last.query}" failed: ${last.error}`;
    } else {
      const mode = last.bypassFilters ? "unfiltered" : "filtered";
      const fb = last.usedFallback ? ", fallback used" : "";
      searchSummary = `Query "${last.query}" -> "${last.outboundQuery}" (${mode}${fb}): ${last.matchedCount} matches from ${last.rawCount} Easynews hits in ${last.durationMs} ms.`;
    }
  }

  return {
    status: 200,
    body: {
      title: "$t:page_label",
      spec: {
        specVersion: 1,
        layout: "detail",
        header: [
          {
            kind: "page-header",
            title: "$t:page_label",
            description: "$t:summary",
          },
        ],
        body: [
          {
            kind: "panel",
            title: "$t:search_test_panel",
            blocks: [
              {
                kind: "widget",
                widget: "ether.settingsForm",
                props: {
                  groups: { $: "searchGroups" },
                  values: { $: "searchValues" },
                  action: "testSearch",
                  submitLabel: "$t:run_search",
                },
              },
            ],
          },
          {
            kind: "panel",
            title: "$t:results_panel",
            blocks: [
              { kind: "text", content: { $: "searchSummary" } },
              {
                kind: "table",
                variant: "app",
                rows: { $: "results" },
                rowKey: { $: "id" },
                empty: { title: "$t:empty_title", description: "$t:empty_desc" },
                columns: [
                  { header: "$t:col_release", cell: { kind: "text", field: { $: "release" } } },
                  { header: "$t:col_quality", cell: { kind: "badge", field: { $: "quality" }, variant: "secondary" } },
                  { header: "$t:col_video", cell: { kind: "text", field: { $: "video" } } },
                  { header: "$t:col_size", align: "right", cell: { kind: "text", field: { $: "size" } } },
                  { header: "$t:col_duration", align: "right", cell: { kind: "text", field: { $: "duration" } } },
                  { header: "$t:col_audio", cell: { kind: "text", field: { $: "languages" } } },
                  { header: "$t:col_subs", cell: { kind: "text", field: { $: "subs" } } },
                ],
              },
            ],
          },
          {
            kind: "stat-tile",
            iconKey: "search",
            accent: hasCreds ? "primary" : "warning",
            label: "$t:account_status",
            value: hasCreds ? "$t:status_configured" : "$t:status_attention",
          },
          {
            kind: "panel",
            title: "$t:search_config",
            blocks: [
              { kind: "text", content: { $: "endpoint" } },
              { kind: "text", content: { $: "sortOrder" } },
              { kind: "text", content: { $: "activeFilters" } },
            ],
          },
        ],
      },
      data: {
        searchGroups: [
          {
            id: "search",
            title: "Search query",
            fields: [
              {
                key: "query",
                label: "Title or query",
                kind: "text",
                placeholder: "The Matrix 1999 or Breaking Bad S01E01",
              },
              {
                key: "bypassFilters",
                label: "Show unfiltered Easynews video hits",
                kind: "bool",
                help: "Skip size, duration, strict title, and TRaSH filters to see raw Easynews results.",
              },
            ],
          },
        ],
        searchValues: {
          query: last?.query || "The Matrix 1999",
          bypassFilters: Boolean(last?.bypassFilters),
        },
        searchSummary,
        results: (last?.rows || []).map((r) => ({
          ...r,
          video: r.video || "-",
          subs: r.subs || "-",
        })),
        endpoint: "Endpoint: Easynews 3.0" + (settings.advancedSearch ? " (advanced)" : ""),
        sortOrder: `Sort order: ${settings.sortOrder}`,
        activeFilters: `Active filters: ${activeFilters}`,
      },
    },
  };
}

export function handle(req: Request) {
  if (req.path === "/ether/configure") return handleConfigure(req);
  if (req.path === "/ether/health") return handleHealth();
  if (req.path === "/ether/test") return handleTest();
  if (req.path === "/ether/action/testSearch") return handleTestSearch(req);
  if (req.path.startsWith("/ether/open/")) return handleOpen(req);
  if (req.path.startsWith("/stream/")) return handleStream(req);
  if (req.path === "/ether/view/overview") return handleOverview();
  return { status: 404, body: { error: { code: "not_found", message: "Route not found." } } };
}

(globalThis as any).handle = handle;

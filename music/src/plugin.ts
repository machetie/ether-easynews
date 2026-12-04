// Hosted Easynews Music source plugin for Ether: answers music category searches (/ether/search),
// lists a release's files (/ether/files/{id}) and opens one file (/ether/open/{id}).
// Runs in QuickJS inside Ether: no external imports, no filesystem, uses the synchronous ether global.
// Helpers below are copied from ../../src/plugin.ts (the video plugin) so this file stays self-contained;
// the source line numbers are those of upstream 1.0.10.

type Request = {
  method: string;
  path: string;
  query?: Record<string, string[] | string>;
  headers?: Record<string, string>;
  body?: unknown;
};

type MusicSettings = {
  username: string;
  maxReleases: number;
  allowPassworded: boolean;
  vetOpenLinks: boolean;
};

const DEFAULT_SETTINGS: MusicSettings = {
  username: "",
  maxReleases: 25,
  allowPassworded: false,
  vetOpenLinks: true,
};

const EASYNEWS_BASE = "https://members.easynews.com";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) EasynewsEther/1.0";
const AUDIO_EXTS = new Set([
  ".flac", ".alac", ".wav", ".aiff", ".aif", ".wv", ".ape", ".mp3", ".m4a", ".aac", ".opus", ".ogg", ".oga", ".wma",
]);
// ether.kv holds at most this many stored releases (r:<id>); the least recently used are dropped.
// Ether's KV quota is 50 MB / 10,000 keys (internal/plugins/store.go KVQuotaBytes/KVQuotaKeys, each key charged
// 256 bytes); records are ~2.3 KB, so ~5,000 records are ~13 MB, which leaves room for the search cache
// (SEARCH_CACHE_ENTRIES 100) and the index keys. Retention has to outlast the Music plugin's 24 h album record
// (~2,500-3,000 new releases a day measured).
const MAX_RELEASE_ENTRIES = 5000;
// Read by planRelease; tests lower it through _internals.setReleaseCapForTests.
let releaseCap = MAX_RELEASE_ENTRIES;
// Ether keeps at most 2000 files of a listing.
const MAX_RELEASE_FILES = 2000;
const SEARCH_ROUTE_CAP_MS = 10000;
// Stored sid/sig targets older than this are not served: Open answers 410 gone so Ether moves
// to another source. Easynews's real sid/sig lifetime is not known; this is a guess, not a measured limit.
const TARGET_MAX_AGE_MS = 6 * 60 * 60 * 1000;

// ── Copied helpers (src/plugin.ts L219-L252 base64, fnv, q; L254 safeDecode) ──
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

// ── Copied (src/plugin.ts L315-L392: readPassword, authHeader, call budget, fault helpers) ──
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

// When the current call started. handle() resets it, because the runtime
// reuses instances across calls.
let callStartedAt = Date.now();

// Milliseconds left in the current call's deadline, less a 1.5 s margin for
// filtering and answering. ether.runtime.limits().deadline is the whole call's
// budget, not the time left, so the time already spent is subtracted here.
// When Ether's deadline passes, a host call still running fails with
// "host call timed out" and the search's results are lost.
function callBudgetLeftMs(): number {
  let dl = 15000;
  try {
    dl = parseDurationMs(ether.runtime.limits()?.deadline, 15000);
  } catch {
    // Keep the default.
  }
  return dl - 1500 - (Date.now() - callStartedAt);
}

function callBudgetTimeoutMs(capMs: number): number {
  return Math.max(1000, Math.min(capMs, callBudgetLeftMs()));
}

// Host faults arrive as Errors whose message is "__ETHER_FAULT__{json}".
// Returns the fault's own message so users never see the raw marker.
function cleanErrorMessage(message: unknown, fallback: string): string {
  if (typeof message !== "string" || !message) return fallback;
  const at = message.indexOf("__ETHER_FAULT__");
  if (at < 0) return message;
  try {
    const fault = JSON.parse(message.slice(at + "__ETHER_FAULT__".length)) as { message?: string };
    if (typeof fault?.message === "string" && fault.message) return fault.message;
  } catch {
    // Fall through.
  }
  return fallback;
}

function isTimeoutFault(e: unknown): boolean {
  const err = e as { code?: string; message?: string };
  return err?.code === "timeout" || (typeof err?.message === "string" && err.message.includes("timed out"));
}


// ── Copied (src/plugin.ts L775-L835 row types and buildSearchUrl, L837-L962 parsers) ──
type SlimRow = {
  // Easynews set id (setid, else set, else colid): one set = one release. "" when the row has none.
  setid: string;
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
const ADV_FILE_EXTS = "m4v,3gp,mov,divx,xvid,wmv,avi,mpg,mpeg,mp4,mkv,avc,flv,webm";
function buildSearchUrl(query: string, settings: { advancedSearch: boolean; sortOrder: string }, perPage: number, fileType?: string, page = 1): string {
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
        setid: "",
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
        setid: String(obj.setid ?? obj.set ?? obj.colid ?? "").trim(),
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

// ── Copied (src/plugin.ts L1446-L1455 coerceEpoch, L1682-L1692 OpenTarget, L1739-L1761 buildDownloadUrl) ──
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
  // Audio searches answer without downURL/dlFarm/dlPort: use the /dl/auto/443/ form (the live probe of
  // 2026-12-04 got 302 to <name>.easynews.com:443, then 206). Changed from the video plugin, which
  // needed an id that the hash does not already end with.
  if (!t.downURL && t.sid && t.sig) {
    return `${EASYNEWS_BASE}/dl/auto/443/${filePart}${qs}`;
  }
  const base = (t.downURL || `${EASYNEWS_BASE}/dl`).replace(/\/+$/, "");
  return `${base}/${filePart}${qs}`;
}

// ── Route Handlers ────────────────────────────────────────────────────────────

// ── Settings ──────────────────────────────────────────────────────────────────

function readSettings(): MusicSettings {
  let raw: Record<string, unknown> = {};
  try {
    raw = (ether.settings.get() || {}) as Record<string, unknown>;
  } catch {
    raw = {};
  }
  return normalizeSettings(raw);
}

function normalizeSettings(raw: Record<string, unknown>): MusicSettings {
  const n = typeof raw.maxReleases === "number" ? raw.maxReleases : typeof raw.maxReleases === "string" && raw.maxReleases.trim() !== "" ? Number(raw.maxReleases) : NaN;
  const maxReleases = Number.isFinite(n) ? Math.min(100, Math.max(1, Math.floor(n))) : DEFAULT_SETTINGS.maxReleases;
  let allowPassworded = DEFAULT_SETTINGS.allowPassworded;
  const ap = raw.allowPassworded;
  if (typeof ap === "boolean") allowPassworded = ap;
  else if (typeof ap === "string") {
    const low = ap.trim().toLowerCase();
    if (low === "true" || low === "1" || low === "yes") allowPassworded = true;
    else if (low === "false" || low === "0" || low === "no") allowPassworded = false;
  }
  let vetOpenLinks = DEFAULT_SETTINGS.vetOpenLinks;
  const vo = raw.vetOpenLinks;
  if (typeof vo === "boolean") vetOpenLinks = vo;
  else if (typeof vo === "string") {
    const low = vo.trim().toLowerCase();
    if (low === "true" || low === "1" || low === "yes") vetOpenLinks = true;
    else if (low === "false" || low === "0" || low === "no") vetOpenLinks = false;
  }
  return {
    username: typeof raw.username === "string" ? raw.username.trim() : DEFAULT_SETTINGS.username,
    maxReleases,
    allowPassworded,
    vetOpenLinks,
  };
}

// ── Release records in KV ─────────────────────────────────────────────────────

// `at` is when the target (sid/sig) came from a real Easynews answer.
type ReleaseFile = { path: string; size: number; target: OpenTarget; at?: number };
// `at` is when the record was last written; `targetsAt` when its targets were last refreshed by a real answer.
// `q` is the latest search query that found the release; Open uses it to refresh stale targets.
type StoredRelease = { name: string; files: ReleaseFile[]; at: number; targetsAt?: number; q?: string };
// What groupIntoReleases returns: one Easynews set, files in play order.
// `key` is the Easynews set id (or the poster + subject stem fallback); the release id comes from it.
type GroupedRelease = { key: string; name: string; poster: string; files: ReleaseFile[] };
// A parsed row plus the open target built from its search answer.
type MusicRow = SlimRow & { target: OpenTarget };

function normaliseReleaseName(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// Stable across searches: the same set key (Easynews setid) always gives the same id.
// "em" + two FNV hashes, hex only (no "_"), 18 characters.
function releaseId(key: string): string {
  const base = key.trim().toLowerCase();
  return "em" + fnv1aHex(base) + fnv1aHex("m|" + base);
}

// Merge a later sighting of a release into the stored one. Files already stored keep their
// position (Ether may hold the earlier listing and fileIndex counts positions) and get a fresh
// target and size; files not seen before are appended. Matching is by exact path.
// `targetsAt` is when the incoming targets came from a real Easynews answer (a search-cache hit passes the
// cache entry's time, not now): a stored file only takes the incoming target when that is not older than its own.
function mergeRelease(existing: StoredRelease | null, incoming: { name: string; files: ReleaseFile[] }, at: number, targetsAt: number = at, q?: string): StoredRelease {
  const files: ReleaseFile[] = existing ? existing.files.map((f) => ({ ...f })) : [];
  const pos = new Map<string, number>();
  files.forEach((f, i) => pos.set(f.path, i));
  // The release name can differ between searches (it is picked by query words); keep the stored one
  // so the same file is not stored twice under two names.
  const inPrefix = incoming.name + "/";
  const keepPrefix = existing ? existing.name + "/" : "";
  let touched = false;
  for (const raw of incoming.files) {
    const f = existing && raw.path.startsWith(inPrefix) ? { ...raw, path: keepPrefix + raw.path.slice(inPrefix.length) } : raw;
    const i = pos.get(f.path);
    if (i !== undefined) {
      if (targetsAt >= (files[i].at ?? existing?.targetsAt ?? 0)) {
        files[i] = { path: f.path, size: f.size, target: f.target, at: targetsAt };
        touched = true;
      }
    } else if (files.length < MAX_RELEASE_FILES) {
      pos.set(f.path, files.length);
      files.push({ path: f.path, size: f.size, target: f.target, at: targetsAt });
      touched = true;
    }
  }
  const prev = existing?.targetsAt ?? 0;
  const keepQ = q || existing?.q;
  return { name: existing?.name || incoming.name, files, at, targetsAt: touched ? Math.max(prev, targetsAt) : prev, ...(keepQ ? { q: keepQ } : {}) };
}

function readRelease(id: string): StoredRelease | null {
  try {
    const raw = ether.kv.get("r:" + id);
    if (!raw) return null;
    const rec = JSON.parse(raw) as StoredRelease;
    if (!rec || !Array.isArray(rec.files)) return null;
    return rec;
  } catch {
    return null;
  }
}

// One small order index per record prefix ("ix:r", "ix:ms"): the keys oldest first, so eviction needs no
// listing and no record reads. Order is a counter kept in the index, so it is strictly increasing even when
// many records are written in one millisecond.
// The index is a superset of the records: callers write the index entries BEFORE the records, so a crash,
// a failed save or an overlapping search can leave an entry without a record (harmless: eviction deletes a
// missing key and moves on) but not the other way round for long. kv.list reconciles it: when the index is
// missing, and once every RECONCILE_EVERY loads (the count lives in the index record). Unindexed keys are
// added with the oldest order, so they go first; entries whose key is gone are dropped.
const RECONCILE_EVERY = 50;
type OrderIndex = { name: string; next: number; keys: string[]; loads: number; dirty: boolean };

function reconcileIndex(ix: OrderIndex, rebuildOrder: boolean): void {
  const prefix = ix.name + ":";
  let listed: string[];
  try {
    const l = ether.kv.list(prefix);
    if (!Array.isArray(l)) return;
    listed = l.filter((k) => typeof k === "string" && k.startsWith(prefix));
  } catch {
    return;
  }
  const live = new Set(listed);
  const known = new Set(ix.keys);
  let lost = listed.filter((k) => !known.has(k));
  if (rebuildOrder || lost.length > 1) {
    // Order unindexed records by their own `at`, then key.
    const aged = lost.map((k) => {
      let t = 0;
      try {
        t = Number((JSON.parse(ether.kv.get(k) || "{}") as { at?: number }).at) || 0;
      } catch {
        t = 0;
      }
      return { k, t };
    });
    aged.sort((x, y) => x.t - y.t || (x.k < y.k ? -1 : 1));
    lost = aged.map((x) => x.k);
  }
  ix.keys = [...lost, ...ix.keys.filter((k) => live.has(k))];
  ix.next = Math.max(ix.next, ix.keys.length + 1);
  ix.dirty = true;
}

function loadIndex(name: string): OrderIndex {
  try {
    const raw = ether.kv.get("ix:" + name);
    if (raw) {
      const d = JSON.parse(raw) as { next?: number; keys?: unknown; loads?: number };
      if (d && typeof d.next === "number" && Array.isArray(d.keys) && d.keys.every((k) => typeof k === "string")) {
        const ix: OrderIndex = { name, next: d.next, keys: d.keys as string[], loads: (Number(d.loads) || 0) + 1, dirty: true };
        if (ix.loads >= RECONCILE_EVERY) {
          ix.loads = 0;
          reconcileIndex(ix, false);
        }
        return ix;
      }
    }
  } catch {
    // Rebuild below.
  }
  const ix: OrderIndex = { name, next: 1, keys: [], loads: 0, dirty: true };
  reconcileIndex(ix, true);
  return ix;
}

// Marks `key` as the newest record and deletes the oldest ones beyond `cap`. A key leaves the index only
// after its delete did not throw; one that cannot be deleted stays indexed and is tried again next time.
function touchIndex(ix: OrderIndex, key: string, cap: number): void {
  const at = ix.keys.indexOf(key);
  if (at >= 0) ix.keys.splice(at, 1);
  ix.keys.push(key);
  ix.next++;
  ix.dirty = true;
  let excess = ix.keys.length - cap;
  if (excess <= 0) return;
  const kept: string[] = [];
  for (const old of ix.keys) {
    if (excess > 0 && old !== key) {
      try {
        ether.kv.delete(old);
        excess--;
        continue;
      } catch {
        // Stays indexed; the next oldest goes instead.
      }
    }
    kept.push(old);
  }
  ix.keys = kept;
}

function saveIndex(ix: OrderIndex): void {
  if (!ix.dirty) return;
  try {
    ether.kv.put("ix:" + ix.name, JSON.stringify({ next: ix.next, keys: ix.keys, loads: ix.loads }));
    ix.dirty = false;
  } catch {
    // Non-fatal: the next reconcile finds the records again.
  }
}

// Merges the incoming files into the stored record and marks it newest in the index (evicting the oldest);
// the caller saves the index and THEN writes the record with putRelease.
function planRelease(id: string, incoming: { name: string; files: ReleaseFile[] }, at: number, targetsAt: number, ix: OrderIndex, q?: string): StoredRelease {
  const merged = mergeRelease(readRelease(id), incoming, at, targetsAt, q);
  try {
    touchIndex(ix, "r:" + id, releaseCap);
  } catch {
    // Non-fatal.
  }
  return merged;
}

function putRelease(id: string, rec: StoredRelease): void {
  try {
    ether.kv.put("r:" + id, JSON.stringify(rec));
  } catch {
    // Non-fatal.
  }
}

// Writes the merged record and keeps at most MAX_RELEASE_ENTRIES records, dropping the oldest written
// (one index read, one index write, the record write and the deletes).
function storeRelease(id: string, incoming: { name: string; files: ReleaseFile[] }, at: number, targetsAt: number = at, q?: string): StoredRelease {
  const ix = loadIndex("r");
  const merged = planRelease(id, incoming, at, targetsAt, ix, q);
  saveIndex(ix);
  putRelease(id, merged);
  return merged;
}

// Opening or listing a release counts as use: moves its index entry to the newest end so an album that is
// still being played is not evicted for a search that wrote later. No write when it already sits in the
// newest quarter. Never throws; nothing is evicted (the key is already counted).
function touchRelease(id: string): void {
  try {
    const ix = loadIndex("r");
    const key = "r:" + id;
    const at = ix.keys.indexOf(key);
    if (at >= 0 && at >= 0.75 * ix.keys.length) return;
    if (at < 0) {
      touchIndex(ix, key, releaseCap);
    } else {
      ix.keys.splice(at, 1);
      ix.keys.push(key);
      ix.next++;
      ix.dirty = true;
    }
    saveIndex(ix);
  } catch {
    // Non-fatal.
  }
}

// ── Grouping (design 7) ───────────────────────────────────────────────────────

const MIN_AUDIO_BYTES = 40000;
const ALBUM_IMAGE_BYTES = 150 * 1024 * 1024;

// Lower case, diacritics off, punctuation and "_" to spaces; one-letter words are ignored.
// Words that say nothing about whose release a set is (see the song rule in groupIntoReleases).
const NAME_COMMON_WORDS = new Set([
  "the", "an", "of", "and", "in", "on", "for", "to", "my", "your", "you", "me", "it", "is",
  "best", "top", "hits", "hit", "greatest", "collection", "various", "artists", "va", "vol", "volume",
  "disc", "cd", "mp3", "flac", "album", "albums", "songs", "song", "music", "new", "week", "pack",
  "love", "live", "remix", "edition", "deluxe", "original", "soundtrack", "ost", "de", "la", "le", "el",
]);

function foldWords(text: string): string[] {
  const folded = text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ");
  return folded.split(" ").filter((w) => w && (w.length > 1 || !/^[a-z0-9]$/.test(w)));
}

function cleanName(s: string): string {
  return s
    .replace(/[\[(]\s*\d+\s*\/\s*\d+\s*[\])]/g, " ")
    .replace(/\byEnc\b.*$/i, " ")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, "")
    .replace(/[\/\\]+/g, " ")
    .trim();
}

function isAutoUnrar(subject: string): boolean {
  return /AutoUnRAR\)\s*$/i.test(subject);
}

// (a) the quoted archive name without .partNN.rar / .rar / .rNN.
function archiveName(subject: string): string {
  const m = /"([^"]+)"/.exec(subject);
  // A quoted name that is not an archive is a plain file name, not a release name.
  if (!m || !/\.(rar|r\d{2,3}|par2|zip)$/i.test(m[1])) return "";
  return cleanName(m[1].replace(/\.part\d+\.rar$/i, "").replace(/\.(rar|r\d{2,3}|par2|zip)$/i, ""));
}

// (b) the subject text before the quoted file name, without part counters and yEnc tails.
function subjectHead(subject: string): string {
  const qi = subject.indexOf('"');
  return cleanName(qi >= 0 ? subject.slice(0, qi) : subject);
}

function commonFilePrefix(fns: string[]): string {
  if (fns.length < 2) return "";
  let p = fns[0];
  for (const f of fns) {
    let i = 0;
    while (i < p.length && i < f.length && p[i].toLowerCase() === f[i].toLowerCase()) i++;
    p = p.slice(0, i);
  }
  p = cleanName(p.replace(/[\s\-_.\d]+$/, ""));
  return p.length >= 6 ? p : "";
}

function wordShare(text: string, qwords: string[]): number {
  if (qwords.length === 0) return 0;
  const have = new Set(foldWords(text));
  let n = 0;
  for (const w of qwords) if (have.has(w)) n++;
  return n / qwords.length;
}

// A name is usable when it holds at least two letters or digits after cleaning (part counters are cleaned off,
// so a subject of only counters leaves nothing).
function isUsableName(name: string): boolean {
  return (name.match(/[\p{L}\p{N}]/gu) || []).length >= 2;
}

// A file name as a release name: folder, extension and leading track numbering ("0204 - ", "03. ", "1-03 ")
// removed. A leading number that is one of the query words (a year, "1979") is kept.
function fileStem(fn: string, qwords: string[] = []): string {
  let s = fn.replace(/^.*[\/\\]/, "").replace(/\.(flac|alac|wav|aiff?|wv|ape|mp3|m4a|aac|opus|og[ga]|wma)$/i, "");
  const m = /^\s*(\d{1,4})(?:-\d{1,3})?(?![\p{L}\p{N}])[\s.\-\u2013_)\]]*/u.exec(s);
  if (m && !qwords.includes(m[1])) s = s.slice(m[0].length);
  s = cleanName(s).replace(/^[\s.\-\u2013\u2014_:]+/, "").trim();
  return s || cleanName(fn);
}

// Release name: the form the plan prefers first ((a) for AutoUnRAR sets, else (b)); another candidate
// from the same set (the other form, the common file name prefix) wins only with a strictly larger
// share of the query words. A subject that gives nothing usable (it starts with the quote, or holds only
// counters) falls back to the common file name prefix, then to the first file name. "" = no usable name.
function pickReleaseName(rows: MusicRow[], qwords: string[]): string {
  const prim: string[] = [];
  const alt: string[] = [];
  for (const r of rows) {
    const a = archiveName(r.subject);
    const b = subjectHead(r.subject);
    const [p, o] = isAutoUnrar(r.subject) ? [a || b, b] : [b || a, a];
    if (p && isUsableName(p) && !prim.includes(p) && prim.length < 8) prim.push(p);
    if (o && isUsableName(o) && !alt.includes(o) && alt.length < 8) alt.push(o);
  }
  const fp = commonFilePrefix(rows.map((r) => r.fn));
  const cands = [...prim, ...alt, ...(fp && isUsableName(fp) ? [fp] : [])];
  let best = "";
  let bestShare = -1;
  for (const c of cands) {
    const sh = wordShare(c, qwords);
    if (sh > bestShare) {
      best = c;
      bestShare = sh;
    }
  }
  if (!best && rows.length > 0) {
    const first = fileStem(rows[0].fn, qwords);
    if (isUsableName(first)) best = first;
  }
  return best.slice(0, 150);
}

// Disc then track from a file name: "01 - x", "01-x", "1-03 x", "0204 - x", "CD2/03 x".
function discTrack(fn: string): { disc: number; track: number } {
  let disc = 1;
  const dm = /(?:^|[\/\\\s_\-\[(])(?:cd|disc|disk)\s*0*(\d{1,2})(?=\D|$)/i.exec(fn);
  if (dm) disc = Number(dm[1]) || 1;
  const base = fn.replace(/^.*[\/\\]/, "").trim();
  let m = /^(\d{1,2})-(\d{2,3})(?=\D|$)/.exec(base);
  if (m) return { disc: Number(m[1]) || 1, track: Number(m[2]) };
  m = /^(\d{2})(\d{2})(?=\D|$)/.exec(base);
  if (m) return { disc: Number(m[1]) || 1, track: Number(m[2]) };
  m = /^(\d{1,3})(?=\D|$)/.exec(base);
  if (m) return { disc, track: Number(m[1]) };
  return { disc, track: 1e6 };
}

function groupKey(r: MusicRow): string {
  if (r.setid) return r.setid;
  return "x|" + r.poster.trim().toLowerCase() + "|" + normaliseReleaseName(subjectHead(r.subject) || r.subject);
}

function isAudioRow(r: MusicRow, allowPassworded: boolean): boolean {
  let ext = r.ext.toLowerCase();
  if (ext && !ext.startsWith(".")) ext = "." + ext;
  if (!AUDIO_EXTS.has(ext)) return false;
  if (r.virus) return false;
  if (r.passwd && !allowPassworded) return false;
  if (r.size < MIN_AUDIO_BYTES) return false;
  // A row or answer without sid or sig cannot be downloaded: not stored as a playable file.
  if (!r.target.sid || !r.target.sig) return false;
  return !r.fn.trimStart().startsWith("._");
}

function groupIntoReleases(rows: MusicRow[], query: string, allowPassworded = false): GroupedRelease[] {
  const qwords = Array.from(new Set(foldWords(query)));
  if (qwords.length === 0) return [];
  const need = Math.max(Math.ceil(qwords.length * 0.6), Math.min(2, qwords.length));

  const sets = new Map<string, MusicRow[]>();
  for (const r of rows) {
    if (!isAudioRow(r, allowPassworded)) continue;
    const k = groupKey(r);
    const list = sets.get(k);
    if (list) list.push(r);
    else sets.set(k, [r]);
  }

  // tier 0: the set's name matched; 1: a set kept because its name and file names together hold enough query
  // words; 2: a single file of a set whose name did not match (after every other release).
  const ranked: Array<GroupedRelease & { share: number; total: number; tier: number }> = [];
  for (const [key, all] of sets) {
    const seen = new Set<string>();
    const uniq: MusicRow[] = [];
    for (const r of all) {
      const d = `${r.fn}\u0000${r.ext.toLowerCase()}\u0000${r.size}`;
      if (seen.has(d)) continue;
      seen.add(d);
      uniq.push(r);
    }
    if (uniq.length === 1 && uniq[0].size > ALBUM_IMAGE_BYTES) continue;
    const ordered = uniq
      .map((r) => ({ r, ...discTrack(r.fn) }))
      .sort((a, b) => a.disc - b.disc || a.track - b.track || (a.r.fn < b.r.fn ? -1 : a.r.fn > b.r.fn ? 1 : 0))
      .map((x) => x.r);

    const name = pickReleaseName(ordered, qwords);
    if (!name) continue;
    const nameShare = wordShare(name, qwords);

    // Name holds under 60 % of the query words. Name plus file names must still hold enough of them.
    if (nameShare < 0.6) {
      // A common word, a year or a number in a compilation's name ("The Best Of 80s Vol 2", "Top 2000 2011 MP3")
      // is not the artist: only a distinctive query word counts.
      const nameHas = foldWords(name).some((w) => qwords.includes(w) && !NAME_COMMON_WORDS.has(w) && !/^\d+$/.test(w));
      if (nameHas) {
        // The artist's album ("Radiohead - OK Computer" for "Radiohead Karma Police"): offer the whole set under
        // its own name and id; Music finds the track by title inside the album. Handled below as tier 1.
      } else {
        // A compilation: offer each matching file alone, one small release each, never the whole set.
        const doneHash = new Set<string>();
        for (const r of ordered) {
          const stem = fileStem(r.fn, qwords);
          if (!stem || !isUsableName(stem) || doneHash.has(r.hash)) continue;
          const hv = new Set(foldWords(stem));
          let n = 0;
          for (const w of qwords) if (hv.has(w)) n++;
          if (n < 2 || n / qwords.length < 0.6) continue;
          doneHash.add(r.hash);
          const files: ReleaseFile[] = [{ path: `${stem.slice(0, 150)}/${r.fn}${r.ext}`, size: r.size, target: r.target }];
          ranked.push({ key: `${key}|f|${r.hash}`, name: stem.slice(0, 150), poster: r.poster, files, share: n / qwords.length, total: r.size, tier: 2 });
        }
        continue;
      }
    }

    const have = new Set([...foldWords(name), ...ordered.flatMap((r) => foldWords(r.fn))]);
    let found = 0;
    for (const w of qwords) if (have.has(w)) found++;
    if (found < need) continue;

    const files: ReleaseFile[] = ordered.map((r) => ({ path: `${name}/${r.fn}${r.ext}`, size: r.size, target: r.target }));
    ranked.push({
      key,
      name,
      poster: ordered[0].poster,
      files,
      share: nameShare,
      total: files.reduce((sum, f) => sum + f.size, 0),
      tier: nameShare >= 0.6 ? 0 : 1,
    });
  }
  ranked.sort((a, b) => a.tier - b.tier || b.share - a.share || b.files.length - a.files.length || b.total - a.total || (a.key < b.key ? -1 : 1));
  return ranked.map(({ key, name, poster, files }) => ({ key, name, poster, files }));
}

// ── Search calls and cache (design 8) ─────────────────────────────────────────

const SEARCH_PAGE_SIZE = 100;
const SEARCH_MAX_PAGES = 4;
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_ENTRIES = 100;
// Pages 2.. are asked only when this much of the call budget is left.
const EXTRA_PAGES_MIN_BUDGET_MS = 5000;
const MAX_CACHED_RELEASES = 100;

// http.fetchMany returns each entry flat ({status, headers, body}) or as {error}; older drafts nested
// the answer under `response`. Accept both. (Copied from src/plugin.ts L1033-L1047.)
type FetchManyEntry = {
  error?: unknown;
  status?: number;
  body?: string;
  response?: { status: number; body?: string };
};

function fanoutResponse(entry: FetchManyEntry | undefined): { status: number; body?: string } | null {
  if (!entry || entry.error) return null;
  if (entry.response && typeof entry.response.status === "number") return entry.response;
  if (typeof entry.status === "number") return { status: entry.status, body: entry.body };
  return null;
}

function searchCacheKey(query: string, allowPassworded: boolean, username = ""): string {
  const base = foldWords(query).join(" ") + "|" + (allowPassworded ? "p" : "") + "|" + username.trim().toLowerCase();
  return "ms:" + fnv1aHex(base) + fnv1aHex("s|" + base);
}

// The cached answer with the time of the real Easynews answer it came from.
function readSearchCache(key: string): { at: number; releases: GroupedRelease[] } | null {
  try {
    const raw = ether.kv.get(key);
    if (!raw) return null;
    const rec = JSON.parse(raw) as { at?: number; releases?: GroupedRelease[] };
    if (!rec || !Array.isArray(rec.releases) || typeof rec.at !== "number") return null;
    if (Date.now() - rec.at > SEARCH_CACHE_TTL_MS) return null;
    return { at: rec.at, releases: rec.releases };
  } catch {
    return null;
  }
}

function writeSearchCache(key: string, releases: GroupedRelease[], at: number): void {
  try {
    const ix = loadIndex("ms");
    touchIndex(ix, key, SEARCH_CACHE_ENTRIES);
    saveIndex(ix);
    ether.kv.put(key, JSON.stringify({ at, releases: releases.slice(0, MAX_CACHED_RELEASES) }));
  } catch {
    // Non-fatal.
  }
}

function payloadRows(payload: SearchPayload): MusicRow[] {
  return payload.rows.map((r) => ({
    ...r,
    target: {
      downURL: payload.downURL,
      dlFarm: payload.dlFarm,
      dlPort: payload.dlPort,
      sid: payload.sid,
      hash: r.hash,
      itemId: r.itemId,
      fn: r.fn,
      ext: r.ext,
      sig: r.sig,
    },
  }));
}

// ── Route handlers ────────────────────────────────────────────────────────────

const notFound = (message: string) => ({ status: 404, body: { error: { code: "not_found", message } } });
const noLogin = () => ({ status: 401, body: { error: { code: "auth", message: "Easynews credentials are not configured." } } });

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
  if (raw.maxReleases !== undefined) {
    const mr = Number(raw.maxReleases);
    if (!Number.isFinite(mr) || mr < 1 || mr > 100) {
      errors["/maxReleases"] = "Choose a limit between 1 and 100.";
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
      body: { status: "attention", reason: "Enter your Easynews username and password in plugin settings." },
    };
  }
  return { status: 200, body: { status: "ok", reason: "" } };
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
  const headers = { Authorization: authHeader(settings.username, password), "User-Agent": USER_AGENT, Accept: "application/json" };
  try {
    const r = ether.http.fetch({ method: "GET", url: `${EASYNEWS_BASE}/2.0/`, headers, timeoutMs: 8000 });
    if (r.status === 401 || r.status === 403) {
      return { status: 200, body: { ok: false, message: "Easynews rejected the username or password." } };
    }
    if (r.status < 200 || r.status >= 300) {
      return { status: 200, body: { ok: false, message: `Easynews answered HTTP ${r.status}.` } };
    }
    return { status: 200, body: { ok: true, message: "Connected to Easynews successfully." } };
  } catch (e: unknown) {
    const err = e as { message?: string };
    return { status: 200, body: { ok: false, message: cleanErrorMessage(err?.message, "Could not reach Easynews.") } };
  }
}

// True when any requested category is in the music range 3000-3999.
function wantsMusic(category: string): boolean {
  return category
    .split(",")
    .map((c) => Number(c.trim()))
    .some((c) => Number.isInteger(c) && c >= 3000 && c <= 3999);
}

function handleSearch(req: Request) {
  const query = q(req, "query");
  if (!query || !wantsMusic(q(req, "category"))) return { status: 200, body: { streams: [] } };

  const settings = readSettings();
  const password = readPassword();
  if (!settings.username || !password) return noLogin();

  const cacheKey = searchCacheKey(query, settings.allowPassworded, settings.username);
  const cached = readSearchCache(cacheKey);
  let grouped: GroupedRelease[];
  // When the targets of `grouped` came from a real Easynews answer (a cache hit keeps the cache entry's time).
  let targetsAt: number;
  if (cached) {
    grouped = cached.releases;
    targetsAt = cached.at;
  } else {
    const headers = easynewsHeaders(settings.username, password);
    const searchOpts = { advancedSearch: false, sortOrder: "relevance" };
    let first: SearchPayload;
    try {
      const resp = ether.http.fetch({
        method: "GET",
        url: buildSearchUrl(query, searchOpts, SEARCH_PAGE_SIZE, "AUDIO", 1),
        headers,
        timeoutMs: callBudgetTimeoutMs(SEARCH_ROUTE_CAP_MS),
      });
      if (resp.status === 401 || resp.status === 403) {
        return { status: 502, body: { error: { code: "auth", message: "Easynews rejected the configured username or password." } } };
      }
      if (resp.status === 429) {
        return { status: 429, body: { error: { code: "rate_limited", message: "Easynews is rate limiting search requests.", retryAfterSeconds: 30 } } };
      }
      if (resp.status < 200 || resp.status >= 300) {
        return { status: 502, body: { error: { code: "upstream_unavailable", message: `Easynews returned HTTP ${resp.status}.` } } };
      }
      first = parseEasynewsJson(resp.body || "");
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      const code = err?.code === "auth" ? "auth" : isTimeoutFault(e) ? "timeout" : "upstream_unavailable";
      return { status: 502, body: { error: { code, message: cleanErrorMessage(err?.message, "Could not reach Easynews.") } } };
    }

    let rows = payloadRows(first);
    const lastPage = Math.min(first.numPages, SEARCH_MAX_PAGES);
    if (lastPage > 1 && callBudgetLeftMs() >= EXTRA_PAGES_MIN_BUDGET_MS) {
      const pageTimeout = Math.max(1500, Math.min(6000, callBudgetLeftMs()));
      const reqs = [];
      for (let p = 2; p <= lastPage; p++) {
        reqs.push({ method: "GET", url: buildSearchUrl(query, searchOpts, SEARCH_PAGE_SIZE, "AUDIO", p), headers, timeoutMs: pageTimeout });
      }
      let batch: Array<FetchManyEntry | undefined> = [];
      try {
        batch = ether.http.fetchMany(reqs, { concurrency: Math.min(4, reqs.length) });
      } catch {
        // Extra pages are optional: keep page 1.
      }
      for (const entry of batch) {
        const resp = fanoutResponse(entry);
        if (resp && resp.status >= 200 && resp.status < 300 && resp.body) {
          try {
            rows = rows.concat(payloadRows(parseEasynewsJson(resp.body)));
          } catch {
            // Ignore a malformed extra page.
          }
        }
      }
    }
    grouped = groupIntoReleases(rows, query, settings.allowPassworded);
    targetsAt = Date.now();
    writeSearchCache(cacheKey, grouped, targetsAt);
  }

  const now = Date.now();
  // One index read and one write for the whole answer, saved BEFORE the records are written.
  const ix = loadIndex("r");
  const planned = grouped.slice(0, settings.maxReleases).map((g) => {
    const id = releaseId(g.key);
    return { id, rec: planRelease(id, g, now, targetsAt, ix, query) };
  });
  saveIndex(ix);
  const streams = planned.map(({ id, rec }) => {
    putRelease(id, rec);
    // What /ether/files will list: the merged record, not only this search's rows.
    const size = rec.files.reduce((sum, f) => sum + f.size, 0);
    return {
      name: "Easynews",
      title: rec.name,
      ether: { lazy: true, id, releaseName: rec.name, ...(size > 0 ? { size } : {}) },
    };
  });
  return { status: 200, body: { streams } };
}

function gone() {
  return { status: 410, body: { error: { code: "gone", message: "Release expired; search again." } } };
}

function handleFiles(req: Request) {
  const id = safeDecode(req.path.slice("/ether/files/".length)).trim();
  const rec = id ? readRelease(id) : null;
  if (!rec) return gone();
  touchRelease(id);
  return { status: 200, body: { files: rec.files.map((f) => ({ path: f.path, size: f.size })) } };
}

// Authorization and Accept headers for an Easynews request.
function easynewsHeaders(username: string, password: string): Record<string, string> {
  return { Authorization: authHeader(username, password), "User-Agent": USER_AGENT, Accept: "application/json, */*;q=0.9" };
}

// Open has 3 s (sdk/AGENTS.md, "Per-route call limits": `/ether/open*`; read at run time from ether.runtime.limits().deadline).
// handleOpen sets openDeadlineAt = min(5 s, deadline - 700 ms reserve). A refresh gets min(2300, time left - 400) and is skipped under 800 ms.
const OPEN_REFRESH_CAP_MS = 2300;
const OPEN_REFRESH_MARGIN_MS = 400;
const OPEN_REFRESH_MIN_MS = 800;

const FORMAT_TOKEN = /^(flac|mp3|aac|alac|wav|\d+bit|\d+-bit|\d+khz|vinyl|web|cd|cd\d+|lossless|remaster|remastered|deluxe|edition|hi-res|hires|-)$/i;

// A search query from a release name built out of paths: bracket groups, bare numbers and format or
// quality words are removed ("Fleetwood Mac - 1977 - Rumours [24bit 96kHz Vinyl FLAC]" -> "Fleetwood Mac Rumours").
// An empty result falls back to the name itself.
function cleanReleaseQuery(name: string): string {
  let base = name.replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, " ");
  // Scene-style names: "Artist-Album-2LP-24BIT-FLAC-1998-GROUP".
  // Scene style = at least three unspaced hyphens; its last token (no spaces) is the group tag.
  if ((name.match(/\S-\S/g) || []).length >= 3) base = base.replace(/-[^-\s]*\s*$/, "");
  // "-" "_" "." are separators here; a leading "-" would read as an exclude in Easynews search.
  const words = base
    .split(/[\s_.\-]+/)
    .filter((w) => w && !/^\d+$/.test(w) && !/^(\d+lp|cd\d*|disc\d*|\d+cd)$/i.test(w) && !FORMAT_TOKEN.test(w));
  return words.join(" ").trim() || name;
}

// Outcome of the latest refreshRelease call (no_group, ok, skipped_budget, ...), read by handleOpen.
let lastRefreshOutcome = "";
// When set (handleOpen), the time by which the whole open must be answered; refresh requests are clamped to it.
let openDeadlineAt = 0;

function logRefresh(fields: Record<string, unknown>, kind = "refresh"): void {
  try {
    if (typeof ether.log === "function") ether.log("info", `${kind} ${fields.outcome} q="${String(fields.query ?? "")}"${fields.status !== undefined ? " status=" + fields.status : ""} ms=${String(fields.ms ?? "")}`, fields);
  } catch {
    // Logging never affects the answer.
  }
}

// Searches Easynews (pages 1-4, audio, relevance, one parallel fetchMany) for the query that found the release
// (stored `q`, else a cleaned name) to renew the stale or incomplete targets of record `id`. Returns the merged
// and stored record, or null on any failure. Reads and writes no search cache.
// With rec === null (record forgotten) the release is rebuilt from `hintName` (the first path segment Ether sent)
// and stored through the normal index path ("rebuild" in the log).
// `filePath` is the file the caller needs: its title joins the release query in one of the four requests, because a
// big set's files spread over many result pages and the wanted track may not be among the first 400 rows.
// `byTrack` (rebuild retry): search artist + track title on pages 1-4 instead of the release query, and when no group has
// the id, take the group that holds a file with the wanted file name.
function refreshRelease(id: string, rec: StoredRelease | null, password: string, hintName = "", filePath = "", byTrack = false): StoredRelease | null {
  const t0 = Date.now();
  const kind = rec ? "refresh" : byTrack ? "rebuild-track" : "rebuild";
  const fileBase = filePath.slice(filePath.lastIndexOf("/") + 1).replace(/\.[a-z0-9]{2,5}$/i, "");
  let query = rec?.q || cleanReleaseQuery(rec ? rec.name : hintName);
  if (byTrack) {
    // The release name is usually "Artist - Album ..."; its first part is the artist.
    const dash = hintName.indexOf(" - ");
    const artist = cleanReleaseQuery(dash > 0 ? hintName.slice(0, dash) : hintName);
    const title = fileBase ? cleanReleaseQuery(fileBase) : "";
    query = `${artist} ${title}`.trim();
  }
  let outcome = "error";
  lastRefreshOutcome = "";
  let status: number | undefined;
  try {
    let dl = 3000;
    try {
      dl = parseDurationMs(ether.runtime.limits()?.deadline, 3000);
    } catch {
      // Keep the default.
    }
    let timeoutMs = Math.min(OPEN_REFRESH_CAP_MS, dl - (Date.now() - callStartedAt) - OPEN_REFRESH_MARGIN_MS);
    if (openDeadlineAt > 0) timeoutMs = Math.min(timeoutMs, openDeadlineAt - Date.now());
    if (!(timeoutMs >= OPEN_REFRESH_MIN_MS)) {
      outcome = "skipped_budget";
      return null;
    }
    const settings = readSettings();
    const headers = easynewsHeaders(settings.username, password);
    const searchOpts = { advancedSearch: false, sortOrder: "relevance" };
    const reqs = [];
    const title = fileBase ? cleanReleaseQuery(fileBase) : "";
    const trackQuery = !byTrack && title && !/^\d+$/.test(title) ? `${query} ${title}` : "";
    if (trackQuery && trackQuery !== query) {
      reqs.push({ method: "GET", url: buildSearchUrl(trackQuery, searchOpts, SEARCH_PAGE_SIZE, "AUDIO", 1), headers, timeoutMs });
    }
    for (let p = 1; reqs.length < SEARCH_MAX_PAGES; p++) {
      reqs.push({ method: "GET", url: buildSearchUrl(query, searchOpts, SEARCH_PAGE_SIZE, "AUDIO", p), headers, timeoutMs });
    }
    const batch = ether.http.fetchMany(reqs, { concurrency: 4 }) as Array<FetchManyEntry | undefined>;
    let rows: MusicRow[] = [];
    let answered = 0;
    for (const entry of batch) {
      const resp = fanoutResponse(entry);
      if (!resp) continue;
      if (status === undefined || resp.status >= 200 && resp.status < 300 && !(status >= 200 && status < 300)) status = resp.status;
      if (resp.status >= 200 && resp.status < 300 && resp.body) {
        try {
          rows = rows.concat(payloadRows(parseEasynewsJson(resp.body)));
          answered++;
        } catch {
          // Ignore a malformed page.
        }
      }
    }
    if (answered === 0) {
      outcome = status !== undefined && (status < 200 || status >= 300) ? "http_" + status : "error";
      return null;
    }
    const groups = groupIntoReleases(rows, query, settings.allowPassworded);
    let group = groups.find((g) => releaseId(g.key) === id);
    if (!group && byTrack && fileBase) {
      const want = fileBase.toLowerCase();
      group = groups.find((g) => g.files.some((f) => f.path.slice(f.path.lastIndexOf("/") + 1).replace(/\.[a-z0-9]{2,5}$/i, "").toLowerCase() === want));
    }
    if (!group) {
      outcome = "no_group";
      return null;
    }
    const now = Date.now();
    let merged: StoredRelease;
    if (rec) {
      merged = mergeRelease(rec, group, now, now, query);
      putRelease(id, merged);
    } else {
      // The set's picked name depends on the query; the id proves it is the same set, so store it under the
      // name Ether already holds, keeping the paths of its earlier listing valid.
      const from = group.name + "/";
      const named = hintName && hintName !== group.name
        ? { name: hintName, files: group.files.map((f) => (f.path.startsWith(from) ? { ...f, path: hintName + "/" + f.path.slice(from.length) } : f)) }
        : group;
      merged = storeRelease(id, named, now, now, query);
    }
    outcome = "ok";
    return merged;
  } catch {
    return null;
  } finally {
    lastRefreshOutcome = outcome;
    logRefresh({ id, query, outcome, ms: Date.now() - t0, ...(status !== undefined ? { status } : {}) }, kind);
  }
}

// No network call here unless the target is stale (see refreshRelease): Ether allows 3 s. `file` (exact path) wins over `fileIndex` when both
// arrive and disagree; with neither, a one-file release opens its only file.
function openInner(req: Request, ctx: OpenCtx) {
  const id = safeDecode(req.path.slice("/ether/open/".length)).trim();
  let rec = id ? readRelease(id) : null;
  const fileParam = q(req, "file");
  if (!rec) {
    // Forgotten record: rebuild it from the file path's release name, else tell Ether it is gone.
    const hint = fileParam.split("/")[0].trim();
    const password0 = readPassword();
    if (!id || !hint || !readSettings().username || !password0) return openGone(ctx, "no_record");
    rec = refreshRelease(id, null, password0, hint, fileParam);
    ctx.rebuilt = "release";
    let why = rec ? "no_file" : lastRefreshOutcome || "error";
    if (rec && !rec.files.some((f) => f.path === fileParam)) logRefresh({ id, outcome: "no_file" }, "rebuild");
    // The release query can miss a healthy release (no group with this id, or the file not among its rows): retry
    // once with artist + track title, then match the file by name.
    if ((!rec || !rec.files.some((f) => f.path === fileParam)) && (why === "no_group" || why === "no_file")) {
      rec = refreshRelease(id, null, password0, hint, fileParam, true);
      ctx.rebuilt = "release+track";
      why = rec ? "no_file" : lastRefreshOutcome || "error";
    }
    if (!rec || !rec.files.some((f) => f.path === fileParam)) return openGone(ctx, "rebuild_" + why);
  } else {
    touchRelease(id);
  }

  const indexParam = q(req, "fileIndex");
  let pick = -1;
  if (fileParam) {
    // A file name that matches nothing is never answered from fileIndex: after eviction and re-creation an
    // old listing's index can point at another track.
    pick = rec.files.findIndex((f) => f.path === fileParam);
    if (pick < 0) {
      // A record rebuilt or merged from a partial answer can lack the file: one refresh for it, else gone.
      const pw = readPassword();
      const fresh = readSettings().username && pw ? refreshRelease(id, rec, pw, "", fileParam) : null;
      pick = fresh ? fresh.files.findIndex((f) => f.path === fileParam) : -1;
      ctx.refreshed = true;
      if (pick < 0) return openGone(ctx, "refresh_no_file");
      rec = fresh as StoredRelease;
    }
  }
  if (pick < 0 && indexParam !== "") {
    const i = Number(indexParam);
    if (!Number.isInteger(i) || i < 0 || i >= rec.files.length) return notFound("No such file in this release.");
    pick = i;
  }
  if (pick < 0) {
    if (rec.files.length !== 1) {
      return { status: 400, body: { error: { code: "bad_request", message: "Choose a file with file or fileIndex." } } };
    }
    pick = 0;
  }

  const settings = readSettings();
  const password = readPassword();
  if (!settings.username || !password) return noLogin();

  let file = rec.files[pick];
  const usable = (f: ReleaseFile, r: StoredRelease) =>
    !!f.target.sid && !!f.target.sig && Date.now() - (f.at ?? r.targetsAt ?? 0) <= TARGET_MAX_AGE_MS;
  if (!usable(file, rec)) {
    // One refresh from Easynews before giving up; any failure keeps the 410 below.
    const fresh = refreshRelease(id, rec, password, "", file.path);
    ctx.refreshed = true;
    const again = fresh ? fresh.files.find((f) => f.path === file.path) : undefined;
    if (fresh && !again) logRefresh({ id, outcome: "no_file", query: fresh.q || rec.q });
    if (fresh && again && usable(again, fresh)) {
      rec = fresh;
      file = again;
    }
  }
  if (!usable(file, rec)) {
    // 410: this release can no longer be served (a 404/410 from open means "gone"; 502 stays transient).
    ctx.reason = "stale_target";
    return {
      status: 410,
      body: { error: { code: "gone", message: "The stored download link is too old or incomplete; search again." } },
    };
  }

  ctx.file = file.path;
  if (settings.vetOpenLinks) {
    let vetted = vetCached(id, file);
    if (vetted) ctx.vet.push("cached");
    if (!vetted) {
      vetted = vetOnce(ctx, file, settings.username, password);
      if (!vetted && !ctx.refreshed && ctx.rebuilt === "no") {
        // A dead link: one refresh for new sid/sig, then vet again, all inside the open budget.
        const fresh = refreshRelease(id, rec, password, "", file.path);
        ctx.refreshed = true;
        const again = fresh ? fresh.files.find((f) => f.path === file.path) : undefined;
        if (fresh && again && again.target.sig) {
          rec = fresh;
          file = again;
          vetted = vetOnce(ctx, file, settings.username, password, true);
        }
      }
      if (!vetted) return openGone(ctx, "link_dead");
      vetMark(id, file);
    }
  }

  return {
    status: 200,
    body: {
      url: buildDownloadUrl(file.target),
      headers: { Authorization: authHeader(settings.username, password) },
    },
  };
}

type OpenCtx = { file: string; vet: string[]; refreshed: boolean; rebuilt: string; reason: string };

function openGone(ctx: OpenCtx, reason: string) {
  ctx.reason = reason;
  return gone();
}

// ── Open vetting: one small Range GET of the link before answering open ──
// A dead Easynews link otherwise costs Ether its whole 10 s duration probe; a 410 here lets it try the next copy at once.
const OPEN_VET_TIMEOUT_MS = 2500;
const OPEN_TOTAL_BUDGET_MS = 5000; // whole open, well under the 12 s call deadline
const OPEN_CALL_RESERVE_MS = 700; // kept free before the call deadline for answering
const OPEN_VET_MIN_MS = 600; // not enough budget left: answer unvetted, as before
const VET_OK_TTL_MS = 60 * 1000;
const VET_KEY = "vt:ok";
const VET_MAX_ENTRIES = 40;

function vetKey(id: string, f: ReleaseFile): string {
  return id + ":" + fnv1aHex(f.path + "|" + f.target.sig);
}

function readVetMap(): Record<string, number> {
  try {
    const raw = ether.kv.get(VET_KEY);
    const m = raw ? JSON.parse(raw) : {};
    return m && typeof m === "object" ? m : {};
  } catch {
    return {};
  }
}

// True when this link (same file, same sid/sig) passed a vet within the last VET_OK_TTL_MS.
function vetCached(id: string, f: ReleaseFile): boolean {
  const at = readVetMap()[vetKey(id, f)];
  return typeof at === "number" && Date.now() - at >= 0 && Date.now() - at <= VET_OK_TTL_MS;
}

function vetMark(id: string, f: ReleaseFile): void {
  try {
    const now = Date.now();
    const m = readVetMap();
    const keys = Object.keys(m).filter((k) => now - m[k] <= VET_OK_TTL_MS && now - m[k] >= 0);
    const out: Record<string, number> = {};
    for (const k of keys.slice(-(VET_MAX_ENTRIES - 1))) out[k] = m[k];
    out[vetKey(id, f)] = now;
    ether.kv.put(VET_KEY, JSON.stringify(out));
  } catch {
    // The cache only saves a probe.
  }
}

// Bytes the answer proves, or -1 when it carries no byte evidence either way. Counts body (string/array/typed),
// bodyBase64 (decoded length), Content-Length and Content-Range (a-b/total). Explicit zero = an empty body field with
// no bodyBase64, or Content-Length 0.
function vetByteEvidence(r: { headers?: Record<string, string>; body?: unknown; bodyBase64?: unknown }): number {
  const body = r.body as { length?: number; byteLength?: number } | string | null | undefined;
  let n = 0;
  if (typeof body === "string") n = body.length;
  else if (body && typeof body === "object") n = Number(body.byteLength ?? body.length ?? 0) || 0;
  if (n > 0) return n;
  if (typeof r.bodyBase64 === "string" && r.bodyBase64.length > 0) {
    const b64 = r.bodyBase64;
    const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    const d = Math.floor((b64.length * 3) / 4) - pad;
    if (d > 0) return d;
  }
  const cl = probeHeader(r.headers, "content-length");
  if (cl !== "" && Number.isFinite(Number(cl))) {
    if (Number(cl) > 0) return Number(cl);
  }
  const cr = /^bytes\s+(\d+)-(\d+)\//i.exec(probeHeader(r.headers, "content-range").trim());
  if (cr && Number(cr[2]) >= Number(cr[1])) return Number(cr[2]) - Number(cr[1]) + 1;
  if (cl !== "" && Number(cl) === 0) return 0;
  const emptyBodyField = body !== undefined && body !== null && n === 0 && typeof r.bodyBase64 !== "string";
  return emptyBodyField ? 0 : -1;
}

// Milliseconds left for this open: the smaller of the open's own budget and the call deadline
// (ether.runtime.limits().deadline, 3 s for /ether/open*) less a safety reserve.
function openLeftMs(): number {
  return openDeadlineAt - Date.now();
}

// One small Range GET (bytes 0-1023). Dead = 403/404/410 or any non-2xx, an error or timeout, or positive evidence of
// zero bytes, or an HTML page. A 200/206 with no byte evidence is "unknown" and counts as good (logged unknown).
// A 200 means the server ignored Range: the host fetch API has no max-bytes option, so the body is buffered by the host
// (capped at 10 MiB, inside the timeout); a large Content-Length therefore counts as good from headers alone, and an
// oversize/size error counts as good too (headers arrived). Records "status/bytes/ms" in ctx.vet. When under
// OPEN_VET_MIN_MS of the open budget is left no probe is made and the link counts as good (unvetted), unless an earlier probe failed.
function vetOnce(ctx: OpenCtx, f: ReleaseFile, username: string, password: string, afterFail = false): boolean {
  const left = openLeftMs();
  if (left < OPEN_VET_MIN_MS) {
    ctx.vet.push("skipped_budget");
    // After a failed probe an unvetted link is a gamble Ether would pay 10 s for: refuse it instead.
    return !afterFail;
  }
  const t0 = Date.now();
  let status: number | string = "err";
  let bytes = 0;
  let ok = false;
  let tag = "";
  try {
    const r = ether.http.fetch({
      method: "GET",
      url: buildDownloadUrl(f.target),
      headers: { ...easynewsHeaders(username, password), Range: "bytes=0-1023" },
      timeoutMs: Math.min(OPEN_VET_TIMEOUT_MS, left),
    }) as { status?: number; headers?: Record<string, string>; body?: unknown; bodyBase64?: unknown } | undefined;
    if (r && typeof r.status === "number") {
      status = r.status;
      const ev = vetByteEvidence(r);
      const ctype = probeHeader(r.headers, "content-type").toLowerCase();
      const good = r.status === 206 || r.status === 200;
      if (ev < 0) {
        bytes = 0;
        ok = good && !ctype.includes("text/html");
        if (ok) tag = "/unknown";
      } else {
        bytes = ev;
        ok = good && ev >= 1 && !ctype.includes("text/html");
      }
    }
  } catch (e) {
    status = "err";
    const err = e as { code?: string; message?: string };
    const m = `${err?.code ?? ""} ${err?.message ?? ""}`.toLowerCase();
    if (/too_large|too large|size limit|exceed|oversize/.test(m)) {
      ok = true;
      status = "oversize";
    }
  }
  ctx.vet.push(ok && tag ? `${status}/unknown/${Date.now() - t0}ms` : `${status}/${bytes}B/${Date.now() - t0}ms`);
  return ok;
}

// No network call for a fresh target unless vetOpenLinks is on (default): then one small Range GET, see vetOnce.
function handleOpen(req: Request) {
  const t0 = Date.now();
  // The route's real deadline is 3 s for /ether/open* (sdk/AGENTS.md "Per-route call limits"): the open's budget is the
  // smaller of its own 5 s and what the call deadline leaves after a safety reserve.
  let callDl = 3000;
  try {
    callDl = parseDurationMs(ether.runtime.limits()?.deadline, 3000);
  } catch {
    // Keep the default.
  }
  openDeadlineAt = Math.min(t0 + OPEN_TOTAL_BUDGET_MS, callStartedAt + callDl - OPEN_CALL_RESERVE_MS);
  const ctx: OpenCtx = { file: "", vet: [], refreshed: false, rebuilt: "no", reason: "" };
  let res: { status: number };
  try {
    res = openInner(req, ctx);
  } finally {
    openDeadlineAt = 0;
  }
  const id = safeDecode(req.path.slice("/ether/open/".length)).trim();
  const outcome = res.status === 200 ? "ok" : res.status === 410 ? "gone:" + (ctx.reason || "unknown") : "status" + res.status;
  const file = ctx.file || q(req, "file");
  const line =
    `open ${id} file="${file.slice(file.lastIndexOf("/") + 1)}" vet=${ctx.vet.length ? ctx.vet.join(">") : "none"}` +
    ` refreshed=${ctx.refreshed ? "yes" : "no"} rebuilt=${ctx.rebuilt} outcome=${outcome} total=${Date.now() - t0}ms`;
  try {
    if (typeof ether.log === "function") ether.log("info", line, { id, vet: ctx.vet, refreshed: ctx.refreshed, rebuilt: ctx.rebuilt, outcome, ms: Date.now() - t0 });
  } catch {
    // Logging never affects the answer.
  }
  return res;
}

// ── Link-lifetime probe (test build): how long does a stored sid/sig download link keep working? ──
// Scheduled every 15 min (manifest ether.schedule). Adopts a few fresh targets, copies them, and range-GETs
// them each run until they fail twice in a row or reach 30 h. State lives in KV key "lp:state".
const LP_KEY = "lp:state";
const LP_ADOPT_WINDOW_MS = 2 * 60 * 60 * 1000;
const LP_MAX_PROBES = 4;
const LP_SCAN_RECORDS = 50;
const LP_ADOPT_MAX_AGE_MS = 20 * 60 * 1000;
const LP_MAX_AGE_MS = 30 * 60 * 60 * 1000;
const LP_KEEP_STATUSES = 40;
const LP_TIMEOUT_MS = 8000;

type LinkProbe = {
  id: string;
  path: string;
  target: OpenTarget;
  born: number;
  lastOkAge?: number;
  firstFailAge?: number;
  fails: number;
  statuses: Array<[number, number | string]>;
  done: boolean;
};
type LinkProbeState = { started: number; probes: LinkProbe[] };

function logProbe(message: string): void {
  try {
    if (typeof ether.log === "function") ether.log("info", message);
  } catch {
    // Logging never affects the answer.
  }
}

function readProbeState(): LinkProbeState | null {
  try {
    const raw = ether.kv.get(LP_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as LinkProbeState;
    if (d && typeof d.started === "number" && Array.isArray(d.probes)) return d;
  } catch {
    // Start over below.
  }
  return null;
}

function targetComplete(t: OpenTarget | undefined): boolean {
  return !!t && !!t.sid && !!t.sig && !!t.hash;
}

// Newest releases first, read without touching the index (no counters, no reconcile).
function adoptProbes(state: LinkProbeState, now: number): void {
  let keys: string[] = [];
  try {
    const raw = ether.kv.get("ix:r");
    const d = raw ? (JSON.parse(raw) as { keys?: unknown }) : null;
    if (d && Array.isArray(d.keys)) keys = (d.keys as unknown[]).filter((k): k is string => typeof k === "string");
  } catch {
    return;
  }
  const seen = new Set(state.probes.map((p) => p.id));
  let scanned = 0;
  for (let i = keys.length - 1; i >= 0 && scanned < LP_SCAN_RECORDS && state.probes.length < LP_MAX_PROBES; i--) {
    scanned++;
    const id = keys[i].startsWith("r:") ? keys[i].slice(2) : keys[i];
    if (seen.has(id)) continue;
    const rec = readRelease(id);
    if (!rec) continue;
    for (const f of rec.files) {
      const born = f.at ?? rec.targetsAt ?? 0;
      if (!born || now - born > LP_ADOPT_MAX_AGE_MS || !targetComplete(f.target)) continue;
      seen.add(id);
      state.probes.push({ id, path: f.path, target: { ...f.target }, born, fails: 0, statuses: [], done: false });
      break;
    }
  }
}

function probeHeader(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return "";
  for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return String(headers[k] ?? "");
  return "";
}

function handleLinkProbe() {
  const now = Date.now();
  let state: LinkProbeState = { started: now, probes: [] };
  try {
    const settings = readSettings();
    const password = readPassword();
    if (!settings.username || !password) return { status: 200, body: { status: "no_login" } };

    state = readProbeState() ?? state;
    if (now - state.started < LP_ADOPT_WINDOW_MS && state.probes.length < LP_MAX_PROBES) adoptProbes(state, now);

    const active = state.probes.filter((p) => !p.done);
    if (active.length > 0) {
      const headers = { ...easynewsHeaders(settings.username, password), Range: "bytes=0-1023" };
      const reqs = active.map((p) => ({ method: "GET", url: buildDownloadUrl(p.target), headers, timeoutMs: LP_TIMEOUT_MS }));
      let batch: Array<(FetchManyEntry & { headers?: Record<string, string> }) | undefined> = [];
      try {
        batch = ether.http.fetchMany(reqs, { concurrency: 4 }) as typeof batch;
      } catch {
        batch = [];
      }
      active.forEach((p, i) => {
        const entry = batch[i];
        const resp = fanoutResponse(entry);
        const status = resp ? resp.status : undefined;
        const ctype = probeHeader(entry?.headers, "content-type").toLowerCase();
        const ok = status === 206 || (status === 200 && !ctype.includes("text/html"));
        const age = Math.max(0, Math.round((now - p.born) / 60000));
        p.statuses.push([age, status ?? "err"]);
        if (p.statuses.length > LP_KEEP_STATUSES) p.statuses.splice(0, p.statuses.length - LP_KEEP_STATUSES);
        if (ok) {
          p.lastOkAge = age;
          p.fails = 0;
        } else {
          p.fails++;
          if (p.firstFailAge === undefined) p.firstFailAge = age;
        }
        logProbe(`linkprobe ${p.id} age=${age}m status=${status ?? "err"} ${ok ? "ok" : "fail"}`);
        const old = now - p.born > LP_MAX_AGE_MS;
        if (p.fails >= 2 || old) {
          p.done = true;
          const tail = ok && old ? "alive>30h" : `firstFail=${p.firstFailAge ?? "none"}m`;
          logProbe(`linkprobe done ${p.id} lastOk=${p.lastOkAge ?? "none"}m ${tail}`);
        }
      });
    }
    try {
      ether.kv.put(LP_KEY, JSON.stringify(state));
    } catch {
      // Non-fatal: the next run starts from the previous state.
    }
  } catch {
    // Never throws out of the route.
  }
  return { status: 200, body: { status: "ok", probes: state.probes.length, active: state.probes.filter((p) => !p.done).length } };
}

export function handle(req: Request) {
  callStartedAt = Date.now();
  if (req.path === "/ether/configure") return handleConfigure(req);
  if (req.path === "/ether/health") return handleHealth();
  if (req.path === "/ether/test") return handleTest();
  if (req.path === "/ether/search") return handleSearch(req);
  if (req.path === "/ether/linkprobe") return handleLinkProbe();
  if (req.path.startsWith("/ether/files/")) return handleFiles(req);
  if (req.path.startsWith("/ether/open/")) return handleOpen(req);
  if (req.path.startsWith("/stream/")) return { status: 200, body: { streams: [] } };
  return notFound("Route not found.");
}

(globalThis as any).handle = handle;

// Internal helpers, exported for the unit tests in music/tests/. The host only calls handle().
export const _internals = {
  AUDIO_EXTS,
  MAX_RELEASE_ENTRIES,
  setReleaseCapForTests: (n: number) => {
    releaseCap = n;
  },
  MAX_RELEASE_FILES,
  parseEasynewsJson,
  parseByteSize,
  buildSearchUrl,
  buildDownloadUrl,
  coerceEpoch,
  normalizeSettings,
  normaliseReleaseName,
  releaseId,
  mergeRelease,
  cleanReleaseQuery,
  readRelease,
  storeRelease,
  groupIntoReleases,
  discTrack,
  pickReleaseName,
  searchCacheKey,
  loadIndex,
  touchIndex,
  saveIndex,
  fileStem,
  TARGET_MAX_AGE_MS,
  wantsMusic,
  fnv1aHex,
  base64EncodeUtf8,
  callBudgetLeftMs,
  callBudgetTimeoutMs,
  OPEN_VET_TIMEOUT_MS,
  OPEN_TOTAL_BUDGET_MS,
  VET_OK_TTL_MS,
};

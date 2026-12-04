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
};

const DEFAULT_SETTINGS: MusicSettings = {
  username: "",
  maxReleases: 25,
  allowPassworded: false,
};

const EASYNEWS_BASE = "https://members.easynews.com";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) EasynewsEther/1.0";
const AUDIO_EXTS = new Set([
  ".flac", ".alac", ".wav", ".aiff", ".aif", ".wv", ".ape", ".mp3", ".m4a", ".aac", ".opus", ".ogg", ".oga", ".wma",
]);
// ether.kv holds at most this many stored releases (r:<id>); the oldest by `at` are dropped.
const MAX_RELEASE_ENTRIES = 300;
// Ether keeps at most 2000 files of a listing.
const MAX_RELEASE_FILES = 2000;
const SEARCH_ROUTE_CAP_MS = 10000;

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
  if (idPart && t.sid && t.sig) {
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
  return {
    username: typeof raw.username === "string" ? raw.username.trim() : DEFAULT_SETTINGS.username,
    maxReleases,
    allowPassworded,
  };
}

// ── Release records in KV ─────────────────────────────────────────────────────

type ReleaseFile = { path: string; size: number; target: OpenTarget };
type StoredRelease = { name: string; files: ReleaseFile[]; at: number };
// What groupIntoReleases returns: one album from one poster, files in play order.
type GroupedRelease = { name: string; poster: string; files: ReleaseFile[] };
// A parsed row plus the open target built from its search answer.
type MusicRow = SlimRow & { target: OpenTarget };

function normaliseReleaseName(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// Stable across searches: the same poster and release name always give the same id.
// "em" + two FNV hashes, hex only (no "_"), 18 characters.
function releaseId(poster: string, name: string): string {
  const base = poster.trim().toLowerCase() + "|" + normaliseReleaseName(name);
  return "em" + fnv1aHex(base) + fnv1aHex("m|" + base);
}

// Merge a later sighting of a release into the stored one. Files already stored keep their
// position (Ether may hold the earlier listing and fileIndex counts positions) and get a fresh
// target and size; files not seen before are appended. Matching is by exact path.
function mergeRelease(existing: StoredRelease | null, incoming: { name: string; files: ReleaseFile[] }, at: number): StoredRelease {
  const files: ReleaseFile[] = existing ? existing.files.map((f) => ({ ...f })) : [];
  const pos = new Map<string, number>();
  files.forEach((f, i) => pos.set(f.path, i));
  for (const f of incoming.files) {
    const i = pos.get(f.path);
    if (i !== undefined) {
      files[i] = { path: f.path, size: f.size, target: f.target };
    } else if (files.length < MAX_RELEASE_FILES) {
      pos.set(f.path, files.length);
      files.push({ path: f.path, size: f.size, target: f.target });
    }
  }
  return { name: existing?.name || incoming.name, files, at };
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

// Writes the merged record and keeps at most MAX_RELEASE_ENTRIES records, dropping the oldest by `at`.
function storeRelease(id: string, incoming: { name: string; files: ReleaseFile[] }, at: number): StoredRelease {
  const merged = mergeRelease(readRelease(id), incoming, at);
  try {
    const keys = ether.kv.list("r:");
    if (Array.isArray(keys) && keys.length >= MAX_RELEASE_ENTRIES && !keys.includes("r:" + id)) {
      const aged = keys.map((k) => {
        let t = 0;
        try {
          t = Number((JSON.parse(ether.kv.get(k) || "{}") as { at?: number }).at) || 0;
        } catch {
          t = 0;
        }
        return { k, t };
      });
      aged.sort((a, b) => a.t - b.t || (a.k < b.k ? -1 : 1));
      for (const old of aged.slice(0, keys.length - MAX_RELEASE_ENTRIES + 1)) {
        try {
          ether.kv.delete(old.k);
        } catch {
          // Ignore.
        }
      }
    }
    ether.kv.put("r:" + id, JSON.stringify(merged));
  } catch {
    // Non-fatal.
  }
  return merged;
}

// ── Grouping ──────────────────────────────────────────────────────────────────

// TODO(M2): group audio rows into releases (same poster + subject stem + time window), order tracks,
// drop images and duplicates, match against the query. Until then nothing is returned.
function groupIntoReleases(_rows: MusicRow[], _query: string): GroupedRelease[] {
  return [];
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

  const url = buildSearchUrl(query, { advancedSearch: false, sortOrder: "relevance" }, 250, "AUDIO", 1);
  let payload: SearchPayload;
  try {
    const resp = ether.http.fetch({
      method: "GET",
      url,
      headers: { Authorization: authHeader(settings.username, password), "User-Agent": USER_AGENT, Accept: "application/json, */*;q=0.9" },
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
    payload = parseEasynewsJson(resp.body || "");
  } catch (e: unknown) {
    const err = e as { code?: string; message?: string };
    const code = err?.code === "auth" ? "auth" : isTimeoutFault(e) ? "timeout" : "upstream_unavailable";
    return { status: 502, body: { error: { code, message: cleanErrorMessage(err?.message, "Could not reach Easynews.") } } };
  }

  const rows: MusicRow[] = payload.rows.map((r) => ({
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

  const now = Date.now();
  const streams = groupIntoReleases(rows, query)
    .slice(0, settings.maxReleases)
    .map((g) => {
      const id = releaseId(g.poster, g.name);
      const rec = storeRelease(id, g, now);
      const size = g.files.reduce((sum, f) => sum + f.size, 0);
      return {
        name: "Easynews",
        title: rec.name,
        ether: { lazy: true, id, releaseName: rec.name, ...(size > 0 ? { size } : {}) },
      };
    });
  return { status: 200, body: { streams } };
}

function handleFiles(req: Request) {
  const id = safeDecode(req.path.slice("/ether/files/".length)).trim();
  const rec = id ? readRelease(id) : null;
  if (!rec) return notFound("Release expired; search again.");
  return { status: 200, body: { files: rec.files.map((f) => ({ path: f.path, size: f.size })) } };
}

// No network call here: Ether allows 3 s. `file` (exact path) wins over `fileIndex` when both
// arrive and disagree; with neither, a one-file release opens its only file.
function handleOpen(req: Request) {
  const id = safeDecode(req.path.slice("/ether/open/".length)).trim();
  const rec = id ? readRelease(id) : null;
  if (!rec) return notFound("Release expired; search again.");

  const fileParam = q(req, "file");
  const indexParam = q(req, "fileIndex");
  let pick = -1;
  if (fileParam) pick = rec.files.findIndex((f) => f.path === fileParam);
  if (pick < 0 && indexParam !== "") {
    const i = Number(indexParam);
    if (!Number.isInteger(i) || i < 0 || i >= rec.files.length) return notFound("No such file in this release.");
    pick = i;
  }
  if (pick < 0) {
    if (fileParam) return notFound("No such file in this release.");
    if (rec.files.length !== 1) {
      return { status: 400, body: { error: { code: "bad_request", message: "Choose a file with file or fileIndex." } } };
    }
    pick = 0;
  }

  const settings = readSettings();
  const password = readPassword();
  if (!settings.username || !password) return noLogin();

  return {
    status: 200,
    body: {
      url: buildDownloadUrl(rec.files[pick].target),
      headers: { Authorization: authHeader(settings.username, password) },
    },
  };
}

export function handle(req: Request) {
  callStartedAt = Date.now();
  if (req.path === "/ether/configure") return handleConfigure(req);
  if (req.path === "/ether/health") return handleHealth();
  if (req.path === "/ether/test") return handleTest();
  if (req.path === "/ether/search") return handleSearch(req);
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
  readRelease,
  storeRelease,
  groupIntoReleases,
  wantsMusic,
  fnv1aHex,
  base64EncodeUtf8,
  callBudgetLeftMs,
  callBudgetTimeoutMs,
};

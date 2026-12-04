// local.5: bigger release cap, files/open count as use, Open refreshes a stale target once.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installFakeEther } from "./helpers/fake-ether.ts";
import type { FakeEther } from "./helpers/fake-ether.ts";
import { hostFault } from "./helpers/fake-ether.ts";
import { PLUGIN_PATH } from "./helpers/plugin-path.ts";

const plugin = await import(PLUGIN_PATH);
const I = plugin._internals;

const realNow = Date.now;
let clock: number | null = null;
Date.now = () => (clock === null ? realNow() : clock);

let fake: FakeEther;
beforeEach(() => {
  clock = null;
  fake = installFakeEther({ route: () => undefined });
  fake.reset();
});
afterEach(() => {
  clock = null;
  I.setReleaseCapForTests(I.MAX_RELEASE_ENTRIES);
});

const search = (query: string) => plugin.handle({ method: "GET", path: "/ether/search", query: { query, category: "3000" } });
const open = (id: string, query?: Record<string, string>) => plugin.handle({ method: "GET", path: `/ether/open/${id}`, query });
const files = (id: string) => plugin.handle({ method: "GET", path: `/ether/files/${id}` });

const tgt = (n: number) => ({ downURL: "", dlFarm: "", dlPort: "", sid: "sid1", hash: `hash${n}`, itemId: "", fn: `T${n}`, ext: ".flac", sig: `s${n}` });
const rf = (n: number) => ({ path: `A - B/T${n}.flac`, size: 1000 + n, target: tgt(n) });
const rkeys = () => Array.from(fake.kv.keys()).filter((k) => k.startsWith("r:"));

let hashN = 0;
function row(setid: string, subject: string, fn: string, sig: string) {
  hashN++;
  return {
    acodec: "MPG123", password: false, setid, set: setid, colid: setid, groups: "alt.binaries.test", subject,
    hash: String(hashN).padStart(40, "0"), runtime: 240, type: "AUDIO", size: 10_000_000 + hashN, hz: 44100,
    timestamp: 1700000000 + hashN, fn, poster: "poster@example.test (P)", extension: ".mp3", virus: false, bps: 320000,
    id: "i" + hashN.toString(16).padStart(3, "0"), sig,
  };
}
const answer = (data: unknown[], sid: string) => ({ status: 200, body: JSON.stringify({ data, sid, numPages: 1 }) });
const album = (sigPrefix: string, sid: string) =>
  answer(
    [
      row("a.par2", 'Alpha Beta - [01/02] - "01 - Song.mp3" yEnc (1/9)', "01 - Song", sigPrefix + "1"),
      row("a.par2", 'Alpha Beta - [02/02] - "02 - Song.mp3" yEnc (1/9)', "02 - Song", sigPrefix + "2"),
    ],
    sid,
  );
const T0 = 1_000_000;
const STALE = T0 + 7 * 60 * 60 * 1000;

test("cap: the real release cap is 5000", () => {
  assert.equal(I.MAX_RELEASE_ENTRIES, 5000);
});

function fill(n: number) {
  I.setReleaseCapForTests(n);
  for (let i = 0; i < n; i++) I.storeRelease(`emc${i}`, { name: "A - B", files: [rf(1)] }, Date.now());
}

test("touch: files and open keep the touched release, the next oldest is evicted", () => {
  for (const route of [(id: string) => files(id), (id: string) => open(id, { fileIndex: "0" })]) {
    fake.reset();
    fill(20);
    assert.equal(route("emc0").status, 200);
    I.storeRelease("emcnew", { name: "A - B", files: [rf(1)] }, Date.now());
    const keys = rkeys();
    assert.equal(keys.length, 20);
    assert.ok(keys.includes("r:emc0"), "touched record survives");
    assert.ok(!keys.includes("r:emc1"), "next oldest evicted");
    assert.ok(keys.includes("r:emcnew"));
  }
});

test("touch: a record in the newest quarter causes no index write", () => {
  fill(20);
  const real = ether.kv.put;
  let ixPuts = 0;
  ether.kv.put = (k: string, v: string) => {
    if (k === "ix:r") ixPuts++;
    return real(k, v);
  };
  assert.equal(files("emc19").status, 200);
  assert.equal(files("emc16").status, 200);
  assert.equal(ixPuts, 0);
  assert.equal(files("emc0").status, 200);
  assert.equal(ixPuts, 1);
});

test("touch: a throwing kv.put does not change the answer", () => {
  fill(20);
  const real = ether.kv.put;
  ether.kv.put = (k: string) => {
    if (k === "ix:r") throw new Error("kv down");
    throw new Error("kv down");
  };
  const f = files("emc0");
  const o = open("emc0", { fileIndex: "0" });
  ether.kv.put = real;
  assert.equal(f.status, 200);
  assert.equal(f.body.files.length, 1);
  assert.equal(o.status, 200);
});

function staleAlbum() {
  clock = T0;
  fake.setRoute(() => album("old", "sid-old"));
  const id = search("Alpha Beta").body.streams[0].ether.id;
  clock = STALE;
  return id;
}

test("open refresh: a stale target is renewed from one search and answered", () => {
  const id = staleAlbum();
  fake.setRoute(() => album("new", "sid-new"));
  const n = fake.requests.length;
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 200);
  assert.equal(fake.requests.length, n + 4);
  assert.match(res.body.url, /sid-new/);
  assert.match(res.body.url, /new1/);
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  assert.equal(rec.files[0].target.sid, "sid-new");
  assert.equal(rec.files[0].at, STALE);
  assert.equal(rec.files.length, 2);
  assert.ok(fake.requests[n].url.includes("fty%5B%5D=AUDIO") || fake.requests[n].url.includes("fty[]=AUDIO"));
  // Now fresh: no further HTTP call.
  assert.equal(open(id, { fileIndex: "1" }).status, 200);
  assert.equal(fake.requests.length, n + 4);
});

test("open refresh: the set missing from the answer keeps the 410", () => {
  const id = staleAlbum();
  fake.setRoute(() => answer([], "sid-new"));
  const n = fake.requests.length;
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 410);
  assert.equal(res.body.error.code, "gone");
  assert.equal(fake.requests.length, n + 4);
});

test("open refresh: HTTP 500, a throwing fetch and 401 keep the 410", () => {
  const id = staleAlbum();
  for (const route of [
    () => ({ status: 500, body: "" }),
    () => {
      throw hostFault("timeout", "host call timed out");
    },
    () => ({ status: 401, body: "" }),
  ]) {
    fake.setRoute(route);
    const res = open(id, { fileIndex: "0" });
    assert.equal(res.status, 410);
    assert.equal(res.body.error.code, "gone");
  }
});

test("open refresh: a fresh target makes no HTTP call", () => {
  clock = T0;
  fake.setRoute(() => album("old", "sid-old"));
  const id = search("Alpha Beta").body.streams[0].ether.id;
  const n = fake.requests.length;
  clock = T0 + 60 * 1000;
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
  assert.equal(fake.requests.length, n);
});

test("open refresh: under 800 ms left in the deadline makes no HTTP call", () => {
  const id = staleAlbum();
  installFakeEtherKeep({ deadline: "1s" });
  fake.setRoute(() => album("new", "sid-new"));
  const n = fake.requests.length;
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 410);
  assert.equal(fake.requests.length, n);
});

// Replaces only the limits of the installed fake, keeping its kv and request log.
function installFakeEtherKeep(limits: Record<string, unknown>) {
  (globalThis as any).ether.runtime = { limits: () => limits };
}

// ── local.6: stored query, cleaned name, pages 1-4, log line ──

const urlQuery = (u: string) => decodeURIComponent((/[?&]gps=([^&]*)/.exec(u)?.[1] || "").replace(/\+/g, " "));
const pageOf = (u: string) => Number(/[?&]pno=(\d+)/.exec(u)?.[1] || "1");

test("cleaner: bracket groups, numbers and format words go", () => {
  assert.equal(I.cleanReleaseQuery("Fleetwood Mac - 1977 - Rumours [24bit 96kHz Vinyl FLAC]"), "Fleetwood Mac Rumours");
  assert.equal(I.cleanReleaseQuery("Alpha Beta (Deluxe Edition) - 2011 {WEB} FLAC"), "Alpha Beta");
  assert.equal(I.cleanReleaseQuery("1977"), "1977");
  assert.equal(I.cleanReleaseQuery("Massive Attack-Mezzanine-2LP-(UK)-24BIT-FLAC-1998-REETKEVER"), "Massive Attack Mezzanine");
  assert.equal(I.cleanReleaseQuery("Fleetwood_Mac-Rumours-CD2-WEB-FLAC-2004"), "Fleetwood Mac Rumours");
});

test("q: search stores the query; a merge keeps it when none is given", () => {
  clock = T0;
  fake.setRoute(() => album("old", "sid-old"));
  const id = search("Alpha Beta").body.streams[0].ether.id;
  assert.equal(JSON.parse(fake.kv.get("r:" + id) as string).q, "Alpha Beta");
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  assert.equal(I.mergeRelease(rec, { name: rec.name, files: [] }, 5).q, "Alpha Beta");
  assert.equal(I.mergeRelease(rec, { name: rec.name, files: [] }, 5, 5, "Other").q, "Other");
});

test("open refresh: uses the stored q, else the cleaned name", () => {
  const id = staleAlbum();
  const queries: string[] = [];
  fake.setRoute((r) => {
    queries.push(urlQuery(r.url));
    return album("new", "sid-new");
  });
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
  // Three pages of the release query plus one page of release query + the wanted track's title.
  assert.ok(queries.length === 4 && queries.filter((x) => x === "Alpha Beta").length === 3, JSON.stringify(queries));
  assert.ok(queries.some((x) => x.startsWith("Alpha Beta ") && x.length > "Alpha Beta ".length), JSON.stringify(queries));

  // Without q the cleaned name is searched.
  fake.reset();
  const id2 = staleAlbum();
  fake.setRoute((r) => {
    queries.push(urlQuery(r.url));
    return album("new", "sid-new");
  });
  const rec = JSON.parse(fake.kv.get("r:" + id2) as string);
  delete rec.q;
  rec.name = rec.name + " [FLAC 24bit]";
  fake.kv.set("r:" + id2, JSON.stringify(rec));
  queries.length = 0;
  open(id2, { fileIndex: "0" });
  const cq = I.cleanReleaseQuery(rec.name);
  assert.ok(queries.length === 4 && queries.filter((x) => x === cq).length === 3 && queries.every((x) => x.startsWith(cq)), JSON.stringify(queries));
  assert.ok(!queries[0].includes("["));
});

test("open refresh: a set found only on page 3 is refreshed", () => {
  const id = staleAlbum();
  fake.setRoute((r) => (pageOf(r.url) === 3 ? album("p3", "sid-p3") : answer([], "sid-x")));
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 200);
  assert.match(res.body.url, /sid-p3/);
});

test("open refresh: writes a log line when ether.log exists, and a throwing log changes nothing", () => {
  const id = staleAlbum();
  const lines: any[] = [];
  (globalThis as any).ether.log = (level: string, msg: string, f: any) => void lines.push({ level, msg, f });
  fake.setRoute(() => album("new", "sid-new"));
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
  // The refresh line, then the one-line open summary.
  assert.equal(lines.length, 2);
  assert.match(lines[1].msg, /^open /);
  assert.equal(lines[0].level, "info");
  assert.match(lines[0].msg, /^refresh ok/);
  assert.equal(lines[0].f.outcome, "ok");
  assert.equal(lines[0].f.id, id);
  assert.equal(lines[0].f.query, "Alpha Beta");
  const id2 = staleAlbum();
  (globalThis as any).ether.log = () => {
    throw new Error("log down");
  };
  fake.setRoute(() => album("new2", "sid-new2"));
  assert.equal(open(id2, { fileIndex: "0" }).status, 200);
  delete (globalThis as any).ether.log;
});

// ── local.6: a forgotten release is rebuilt from the file path, else 410 ──

function forgotten() {
  clock = T0;
  fake.setRoute(() => album("old", "sid-old"));
  const id = search("Alpha Beta").body.streams[0].ether.id;
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  fake.kv.delete("r:" + id);
  const ix = JSON.parse(fake.kv.get("ix:r") as string);
  ix.keys = ix.keys.filter((k: string) => k !== "r:" + id);
  fake.kv.set("ix:r", JSON.stringify(ix));
  clock = T0 + 60 * 1000;
  return { id, path: rec.files[1].path as string };
}

test("open unknown id: file param rebuilds the record, indexes it and serves the file", () => {
  const { id, path } = forgotten();
  const lines: any[] = [];
  (globalThis as any).ether.log = (level: string, msg: string, f: any) => void lines.push({ msg, f });
  fake.setRoute(() => album("new", "sid-new"));
  const n = fake.requests.length;
  const res = open(id, { file: path });
  delete (globalThis as any).ether.log;
  assert.equal(res.status, 200);
  assert.match(res.body.url, /new2/);
  assert.equal(fake.requests.length, n + 4);
  assert.ok(fake.kv.has("r:" + id), "record back in KV");
  assert.ok(JSON.parse(fake.kv.get("ix:r") as string).keys.includes("r:" + id), "and in the index");
  assert.match(lines[0].msg, /^rebuild ok/);
});

test("open unknown id: a rebuilt set keeps the release name Ether sent, so its old paths still open", () => {
  const { id, path } = forgotten();
  const rest = path.slice(path.indexOf("/") + 1);
  const asked = "Alpha Beta (Deluxe Edition) [FLAC]/" + rest;
  fake.setRoute(() => album("new", "sid-new"));
  const res = open(id, { file: asked });
  assert.equal(res.status, 200);
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  assert.equal(rec.name, "Alpha Beta (Deluxe Edition) [FLAC]");
  assert.ok(rec.files.some((f: any) => f.path === asked));
});

test("open unknown id: the set missing from the answer, no file param, or an unknown path answer 410", () => {
  const { id, path } = forgotten();
  fake.setRoute(() => answer([], "sid-x"));
  let res = open(id, { file: path });
  assert.equal(res.status, 410);
  assert.equal(res.body.error.code, "gone");
  assert.equal(res.body.error.message, "Release expired; search again.");
  assert.ok(!fake.kv.has("r:" + id));
  const n = fake.requests.length;
  assert.equal(open(id).status, 410);
  assert.equal(open(id, { fileIndex: "0" }).status, 410);
  assert.equal(fake.requests.length, n, "no file hint, no HTTP call");
  fake.setRoute(() => album("new", "sid-new"));
  assert.equal(open(id, { file: "Alpha Beta/Nope.mp3" }).status, 410);
});

test("files unknown id answers 410 gone", () => {
  const res = files("emnone");
  assert.equal(res.status, 410);
  assert.equal(res.body.error.code, "gone");
});

test("open known id: a file missing from a partial record is found by one refresh", () => {
  const { id } = forgotten();
  fake.setRoute(() => album("old", "sid-old"));
  clock = T0 + 2 * 60 * 1000;
  // Store it again, then cut the record down to its first file, as a partial answer would leave it.
  search("Alpha Beta");
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  const wanted = rec.files[1].path;
  rec.files = rec.files.slice(0, 1);
  fake.kv.set("r:" + id, JSON.stringify(rec));
  fake.setRoute(() => album("new", "sid-new"));
  const res = open(id, { file: wanted });
  assert.equal(res.status, 200);
  assert.ok(JSON.parse(fake.kv.get("r:" + id) as string).files.some((f: any) => f.path === wanted));
});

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
  assert.equal(fake.requests.length, n + 1);
  assert.match(res.body.url, /sid-new/);
  assert.match(res.body.url, /new1/);
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  assert.equal(rec.files[0].target.sid, "sid-new");
  assert.equal(rec.files[0].at, STALE);
  assert.equal(rec.files.length, 2);
  assert.ok(fake.requests[n].url.includes("fty%5B%5D=AUDIO") || fake.requests[n].url.includes("fty[]=AUDIO"));
  // Now fresh: no further HTTP call.
  assert.equal(open(id, { fileIndex: "1" }).status, 200);
  assert.equal(fake.requests.length, n + 1);
});

test("open refresh: the set missing from the answer keeps the 502", () => {
  const id = staleAlbum();
  fake.setRoute(() => answer([], "sid-new"));
  const n = fake.requests.length;
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 502);
  assert.equal(res.body.error.code, "source_unavailable");
  assert.equal(fake.requests.length, n + 1);
});

test("open refresh: HTTP 500, a throwing fetch and 401 keep the 502", () => {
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
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, "source_unavailable");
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
  assert.equal(res.status, 502);
  assert.equal(fake.requests.length, n);
});

// Replaces only the limits of the installed fake, keeping its kv and request log.
function installFakeEtherKeep(limits: Record<string, unknown>) {
  (globalThis as any).ether.runtime = { limits: () => limits };
}

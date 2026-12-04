// Open vetting: one small Range GET before answering open, one refresh on a dead link, 410 otherwise;
// a rebuild that finds nothing retries once with artist + track title; one log line per open.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installFakeEther } from "./helpers/fake-ether.ts";
import type { FakeEther, FakeRequest } from "./helpers/fake-ether.ts";
import { hostFault } from "./helpers/fake-ether.ts";
import { PLUGIN_PATH } from "./helpers/plugin-path.ts";

const plugin = await import(PLUGIN_PATH);
const I = plugin._internals;

const realNow = Date.now;
let clock: number | null = null;
Date.now = () => (clock === null ? realNow() : clock);

let fake: FakeEther;
let lines: string[] = [];
beforeEach(() => {
  clock = null;
  fake = installFakeEther({ route: () => undefined, settings: { vetOpenLinks: true } });
  fake.reset();
  lines = [];
  (globalThis as any).ether.log = (_l: string, msg: string) => void lines.push(msg);
});
afterEach(() => {
  clock = null;
});

const search = (query: string) => plugin.handle({ method: "GET", path: "/ether/search", query: { query, category: "3000" } });
const open = (id: string, query?: Record<string, string>) => plugin.handle({ method: "GET", path: `/ether/open/${id}`, query });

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
const album = (sigPrefix: string, sid: string, setid = "a.par2") =>
  answer(
    [
      row(setid, 'Alpha Beta - [01/02] - "01 - Song.mp3" yEnc (1/9)', "01 - Song", sigPrefix + "1"),
      row(setid, 'Alpha Beta - [02/02] - "02 - Song.mp3" yEnc (1/9)', "02 - Song", sigPrefix + "2"),
    ],
    sid,
  );
const isVet = (r: FakeRequest) => !!r.headers?.Range;
const vets = () => fake.requests.filter(isVet);
const gps = (u: string) => decodeURIComponent((/[?&]gps=([^&]*)/.exec(u)?.[1] || "").replace(/\+/g, " "));
const GOOD = { status: 206, body: "x".repeat(1024) };

function found() {
  clock = 1_000_000;
  fake.setRoute(() => album("old", "sid-old"));
  const id = search("Alpha Beta").body.streams[0].ether.id;
  fake.requests.length = 0;
  lines = [];
  return id;
}

test("vet: defaults are 2.5 s per probe, 5 s per open, 60 s cache, switch on", () => {
  assert.equal(I.OPEN_VET_TIMEOUT_MS, 2500);
  assert.equal(I.OPEN_TOTAL_BUDGET_MS, 5000);
  assert.equal(I.VET_OK_TTL_MS, 60000);
  const schema = JSON.parse(require_schema());
  assert.equal(schema.fields.find((f: any) => f.key === "vetOpenLinks").default, true);
});
function require_schema(): string {
  return readFileSync(new URL("../settings.schema.json", import.meta.url), "utf8");
}
import { readFileSync } from "node:fs";

test("vet ok: a 206 with a body answers 200 after one Range GET", () => {
  const id = found();
  fake.setRoute(() => GOOD);
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 200);
  assert.equal(vets().length, 1);
  assert.equal(vets()[0].headers?.Range, "bytes=0-1023");
  assert.equal(vets()[0].timeoutMs, 2500);
  assert.equal(fake.requests.length, 1);
  assert.match(lines[lines.length - 1], /^open \S+ file="01 - Song\.mp3" vet=206\/1024B\/\d+ms refreshed=no rebuilt=no outcome=ok total=\d+ms$/);
});

test("vet 404 -> refresh -> ok: the new link is vetted and answered", () => {
  const id = found();
  fake.setRoute((r) => (isVet(r) ? (r.url.includes("old") ? { status: 404, body: "" } : GOOD) : album("new", "sid-new")));
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 200);
  assert.match(res.body.url, /new1/);
  assert.equal(vets().length, 2);
  assert.match(lines[lines.length - 1], /vet=404\/0B\/\d+ms>206\/1024B\/\d+ms refreshed=yes rebuilt=no outcome=ok/);
});

test("vet fails again after the refresh: 410 gone, only one refresh", () => {
  const id = found();
  fake.setRoute((r) => (isVet(r) ? { status: 403, body: "no" } : album("new", "sid-new")));
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 410);
  assert.equal(res.body.error.code, "gone");
  assert.equal(vets().length, 2);
  assert.equal(fake.requests.filter((r) => !isVet(r)).length, 4, "one refresh = four search pages");
  assert.match(lines[lines.length - 1], /outcome=gone:link_dead/);
});

test("vet zero bytes, EOF and an HTML 200 count as dead", () => {
  for (const bad of [{ status: 206, body: "" }, { status: 200, headers: { "content-type": "text/html" }, body: "<html>" }]) {
    const id = found();
    fake.setRoute((r) => (isVet(r) ? bad : answer([], "s")));
    assert.equal(open(id, { fileIndex: "0" }).status, 410);
  }
  const id = found();
  fake.setRoute((r) => {
    if (isVet(r)) throw hostFault("eof", "unexpected EOF");
    return answer([], "s");
  });
  assert.equal(open(id, { fileIndex: "0" }).status, 410);
});

// A fake clock that moves by a request's timeout: a vet probe alone, a refresh's parallel search pages together.
function slowRoute(onSearch: () => any) {
  let base: number | null = null;
  return (r: FakeRequest) => {
    if (isVet(r)) {
      base = null;
      clock = (clock as number) + (r.timeoutMs as number);
      throw hostFault("timeout", "host call timed out");
    }
    if (base === null) base = clock as number;
    clock = base + (r.timeoutMs as number);
    return onSearch();
  };
}

test("vet timeout: gone within the budget, never longer than 5 s of (fake) time", () => {
  const id = found();
  const start = clock as number;
  fake.setRoute(slowRoute(() => answer([], "s")));
  const res = open(id, { fileIndex: "0" });
  assert.equal(res.status, 410);
  assert.ok((clock as number) - start <= I.OPEN_TOTAL_BUDGET_MS, `spent ${(clock as number) - start} ms`);
  assert.match(lines[lines.length - 1], /vet=err\/0B\/\d+ms/);
});

test("budget: slow probe, slow refresh, no budget left for the second probe: 410 within 5 s", () => {
  const id = found();
  const start = clock as number;
  fake.setRoute(slowRoute(() => album("new", "sid-new")));
  assert.equal(open(id, { fileIndex: "0" }).status, 410);
  assert.ok((clock as number) - start <= 5000, `spent ${(clock as number) - start} ms`);
  assert.match(lines[lines.length - 1], /skipped_budget refreshed=yes/);
});

test("vetted-good cache: a second open within 60 s skips the probe, after 60 s it probes again", () => {
  const id = found();
  fake.setRoute(() => GOOD);
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
  assert.equal(vets().length, 1);
  clock = (clock as number) + 30_000;
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
  assert.equal(vets().length, 1);
  assert.match(lines[lines.length - 1], /vet=cached/);
  assert.equal(open(id, { fileIndex: "1" }).status, 200, "another file is vetted on its own");
  assert.equal(vets().length, 2);
  clock = (clock as number) + 31_000;
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
  assert.equal(vets().length, 3);
});

test("vetOpenLinks off: no probe, 200 as before", () => {
  const id = found();
  fake.settings.vetOpenLinks = false;
  fake.setRoute(() => undefined);
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
  assert.equal(fake.requests.length, 0);
});

function forgotten() {
  const id = found();
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  fake.kv.delete("r:" + id);
  const ix = JSON.parse(fake.kv.get("ix:r") as string);
  ix.keys = ix.keys.filter((k: string) => k !== "r:" + id);
  fake.kv.set("ix:r", JSON.stringify(ix));
  clock = (clock as number) + 60_000;
  fake.requests.length = 0;
  return { id, path: rec.files[1].path as string };
}

test("rebuild no_group -> track query finds the release by id", () => {
  const { id, path } = forgotten();
  const asked = "Alpha Beta - Gamma [FLAC]/" + path.slice(path.indexOf("/") + 1);
  fake.setRoute((r) => {
    if (isVet(r)) return GOOD;
    return gps(r.url) === "Alpha Beta Song" ? album("trk", "sid-trk") : answer([], "s");
  });
  const res = open(id, { file: asked });
  assert.equal(res.status, 200);
  assert.match(res.body.url, /trk2/);
  const searches = fake.requests.filter((r) => !isVet(r));
  assert.equal(searches.length, 8, "release query round (4 requests) then track query round (4 pages)");
  assert.deepEqual(searches.slice(4).map((r) => gps(r.url)), ["Alpha Beta Song", "Alpha Beta Song", "Alpha Beta Song", "Alpha Beta Song"]);
  assert.ok(fake.kv.has("r:" + id));
  assert.ok(lines.some((l) => /^rebuild-track ok/.test(l)));
  assert.match(lines[lines.length - 1], /rebuilt=release\+track outcome=ok/);
});

test("rebuild no_group -> track query matches the file by name in a differently keyed set", () => {
  const { id, path } = forgotten();
  fake.setRoute((r) => {
    if (isVet(r)) return GOOD;
    return gps(r.url).includes("Song") ? album("other", "sid-o", "zzz.par2") : answer([], "s");
  });
  const res = open(id, { file: path });
  assert.equal(res.status, 200);
  assert.match(res.body.url, /other2/);
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  assert.ok(rec.files.some((f: any) => f.path === path));
});

test("rebuild fails with both queries: 410 gone", () => {
  const { id, path } = forgotten();
  fake.setRoute((r) => (isVet(r) ? GOOD : answer([], "s")));
  const res = open(id, { file: path });
  assert.equal(res.status, 410);
  assert.equal(vets().length, 0);
  assert.match(lines[lines.length - 1], /rebuilt=release\+track outcome=gone:rebuild_no_group/);
});

test("rebuild: an HTTP error is not retried with the track query", () => {
  const { id, path } = forgotten();
  fake.setRoute(() => ({ status: 500, body: "" }));
  assert.equal(open(id, { file: path }).status, 410);
  assert.equal(fake.requests.length, 4);
});

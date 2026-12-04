// M1: files and open served from a KV record, merge rule, no-login, category and stream answers.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installFakeEther } from "./helpers/fake-ether.ts";
import type { FakeEther } from "./helpers/fake-ether.ts";
import { PLUGIN_PATH } from "./helpers/plugin-path.ts";

const plugin = await import(PLUGIN_PATH);
const { mergeRelease, releaseId, MAX_RELEASE_ENTRIES } = plugin._internals;

let fake: FakeEther;
beforeEach(() => {
  fake = installFakeEther({ route: () => undefined });
  fake.reset();
});

const target = (n: number, sig = "s") => ({
  downURL: "https://dl.easynews.test/dl",
  dlFarm: "farm",
  dlPort: "443",
  sid: "sid1",
  hash: `hash${n}`,
  itemId: "",
  fn: `Track ${n}`,
  ext: ".flac",
  sig: `${sig}${n}`,
});
const file = (n: number, sig?: string) => ({ path: `Artist - Album/Track ${n}.flac`, size: 1000 + n, target: target(n, sig) });
const put = (id: string, files: any[], at = 1) => fake.kv.set("r:" + id, JSON.stringify({ name: "Artist - Album", files, at }));
const get = (path: string) => plugin.handle({ method: "GET", path });
const open = (id: string, query?: Record<string, string>) => plugin.handle({ method: "GET", path: `/ether/open/${id}`, query });

test("files: lists path and size in stored order", () => {
  put("emabc", [file(1), file(2), file(3)]);
  const res = get("/ether/files/emabc");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.files, [1, 2, 3].map((n) => ({ path: `Artist - Album/Track ${n}.flac`, size: 1000 + n })));
});

test("files and open: unknown id answers 404", () => {
  assert.equal(get("/ether/files/emnone").status, 404);
  assert.equal(open("emnone").status, 404);
});

test("open: fileIndex round trip returns the download URL and Basic header", () => {
  put("emabc", [file(1), file(2), file(3)]);
  const res = open("emabc", { fileIndex: "1" });
  assert.equal(res.status, 200);
  assert.match(res.body.url, /^https:\/\/dl\.easynews\.test\/dl\/farm\/443\/hash2\.flac\/Track%202\.flac\?sid=sid1&sig=s2$/);
  assert.equal(res.body.headers.Authorization, "Basic " + plugin._internals.base64EncodeUtf8("tester:test-password"));
});

test("open: fileIndex out of range or not a number answers 404", () => {
  put("emabc", [file(1), file(2)]);
  assert.equal(open("emabc", { fileIndex: "2" }).status, 404);
  assert.equal(open("emabc", { fileIndex: "-1" }).status, 404);
  assert.equal(open("emabc", { fileIndex: "x" }).status, 404);
});

test("open: file matches the exact path", () => {
  put("emabc", [file(1), file(2), file(3)]);
  const res = open("emabc", { file: "Artist - Album/Track 3.flac" });
  assert.equal(res.status, 200);
  assert.match(res.body.url, /hash3\.flac/);
  assert.equal(open("emabc", { file: "Artist - Album/Nope.flac" }).status, 404);
});

test("open: file wins over a disagreeing fileIndex", () => {
  put("emabc", [file(1), file(2), file(3)]);
  const res = open("emabc", { file: "Artist - Album/Track 3.flac", fileIndex: "0" });
  assert.equal(res.status, 200);
  assert.match(res.body.url, /hash3\.flac/);
});

test("open: a one-file release opens with neither parameter, a longer one answers 400", () => {
  put("emone", [file(1)]);
  const res = open("emone");
  assert.equal(res.status, 200);
  assert.match(res.body.url, /hash1\.flac/);
  put("emtwo", [file(1), file(2)]);
  assert.equal(open("emtwo").status, 400);
});

test("open: no login answers 401", () => {
  const nologin = installFakeEther({ route: () => undefined, settings: { username: "" } });
  nologin.kv.set("r:emone", JSON.stringify({ name: "A", files: [file(1)], at: 1 }));
  assert.equal(open("emone", { fileIndex: "0" }).status, 401);
});

test("open: makes no HTTP call", () => {
  put("emabc", [file(1)]);
  assert.equal(open("emabc", { fileIndex: "0" }).status, 200);
  assert.equal(fake.requests.length, 0);
});

test("mergeRelease: stored files keep their position and get a fresh target, new files are appended", () => {
  const first = mergeRelease(null, { name: "A", files: [file(1), file(2)] }, 1);
  const second = mergeRelease(first, { name: "other", files: [file(3), file(2, "fresh"), file(4)] }, 2);
  assert.deepEqual(second.files.map((f: any) => f.path), [1, 2, 3, 4].map((n) => `Artist - Album/Track ${n}.flac`));
  assert.equal(second.files[1].target.sig, "fresh2");
  assert.equal(second.files[0].target.sig, "s1");
  assert.equal(second.name, "A");
  assert.equal(second.at, 2);
});

test("storeRelease: merges into the record and caps the number of records, dropping the oldest", () => {
  const { storeRelease, readRelease } = plugin._internals;
  storeRelease("emx", { name: "A", files: [file(1)] }, 10);
  const merged = storeRelease("emx", { name: "A", files: [file(2)] }, 20);
  assert.equal(merged.files.length, 2);
  assert.equal(readRelease("emx").files.length, 2);
  for (let i = 0; i < MAX_RELEASE_ENTRIES + 5; i++) storeRelease(`emc${i}`, { name: "A", files: [file(1)] }, 100 + i);
  const keys = Array.from(fake.kv.keys()).filter((k) => k.startsWith("r:"));
  assert.equal(keys.length, MAX_RELEASE_ENTRIES);
  assert.ok(!keys.includes("r:emx"), "oldest record dropped");
  assert.ok(keys.includes(`r:emc${MAX_RELEASE_ENTRIES + 4}`), "newest record kept");
});

test("releaseId: stable, hex, no underscore, within 64 characters", () => {
  const a = releaseId("Poster <p@x>", "Artist - Album (2019) [FLAC]");
  assert.equal(a, releaseId("poster <p@x>", "artist   album 2019 flac"));
  assert.notEqual(a, releaseId("other", "Artist - Album (2019) [FLAC]"));
  assert.match(a, /^em[0-9a-f]+$/);
  assert.ok(a.length <= 64);
});

test("search: category 2000 answers empty and makes no HTTP call", () => {
  const res = plugin.handle({ method: "GET", path: "/ether/search", query: { query: "Artist Album", category: "2000" } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { streams: [] });
  assert.equal(fake.requests.length, 0);
});

test("search: a music category sends one AUDIO search and answers empty until grouping exists", () => {
  fake.setRoute(() => ({ status: 200, body: JSON.stringify({ data: [], downURL: "https://dl.easynews.test/dl", dlFarm: "f", dlPort: "443", sid: "s", numPages: 1 }) }));
  const res = plugin.handle({ method: "GET", path: "/ether/search", query: { query: "Artist Album", category: "3000,3010,3040" } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { streams: [] });
  assert.equal(fake.requests.length, 1);
  const u = new URL(fake.requests[0].url);
  assert.equal(u.searchParams.get("fty[]"), "AUDIO");
  assert.equal(u.searchParams.get("gps"), "Artist Album");
  assert.equal(u.searchParams.get("pby"), "250");
});

test("search: no login answers 401 without an HTTP call", () => {
  installFakeEther({ route: () => undefined, settings: { username: "" } });
  const res = plugin.handle({ method: "GET", path: "/ether/search", query: { query: "A B", category: "3000" } });
  assert.equal(res.status, 401);
});

test("stream: movie ids answer an empty list", () => {
  const res = get("/stream/movie/tt1.json");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { streams: [] });
  assert.equal(fake.requests.length, 0);
});

test("configure, health and test answer", () => {
  assert.deepEqual(plugin.handle({ method: "POST", path: "/ether/configure", body: { maxReleases: 500 } }).body.errors, { "/maxReleases": "Choose a limit between 1 and 100." });
  assert.equal(get("/ether/health").body.status, "ok");
  installFakeEther({ route: () => undefined, settings: { username: "" } });
  assert.equal(get("/ether/health").body.status, "attention");
  assert.equal(get("/ether/test").body.ok, false);
});

test("unknown routes answer 404", () => {
  assert.equal(get("/nope").status, 404);
});

// Review fixes: deterministic eviction, KV cost, target age, compilation song hits, open rules, naming from
// the real probe subject shapes, URL encoding, secrets.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { installFakeEther } from "./helpers/fake-ether.ts";
import type { FakeEther } from "./helpers/fake-ether.ts";
import { PLUGIN_PATH } from "./helpers/plugin-path.ts";

const plugin = await import(PLUGIN_PATH);
const I = plugin._internals;
const fixtureText = (n: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${n}.json`, import.meta.url)), "utf8");

// A clock the tests move by hand; null = the real one.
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
});

const search = (query: string) => plugin.handle({ method: "GET", path: "/ether/search", query: { query, category: "3000" } });
const open = (id: string, query?: Record<string, string>) => plugin.handle({ method: "GET", path: `/ether/open/${id}`, query });
const files = (id: string) => plugin.handle({ method: "GET", path: `/ether/files/${id}` });

let hashN = 0;
// A row in the shape of the probe's object rows. sid/sig are test placeholders, not real values.
function row(setid: string, subject: string, fn: string, ext = ".mp3", extra: Record<string, unknown> = {}) {
  hashN++;
  return {
    acodec: "MPG123", password: false, setid, set: setid, colid: setid, groups: "alt.binaries.test", subject,
    hash: String(hashN).padStart(40, "0"), runtime: 240, type: "AUDIO", size: 10_000_000 + hashN, hz: 44100,
    timestamp: 1700000000 + hashN, fn, poster: "poster@example.test (P)", extension: ext, virus: false, bps: 320000,
    id: "i" + hashN.toString(16).padStart(3, "0"), sig: "sig-" + hashN, ...extra,
  };
}
const answer = (data: unknown[], sid = "sid-t") => ({ status: 200, body: JSON.stringify({ data, sid, numPages: 1 }) });
const rowsFor = (data: any[], sid = "sid-t") =>
  data.map((r) => {
    const p = I.parseEasynewsJson(JSON.stringify({ data: [r], sid }));
    const x = p.rows[0];
    return { ...x, target: { downURL: "", dlFarm: "", dlPort: "", sid: p.sid, hash: x.hash, itemId: x.itemId, fn: x.fn, ext: x.ext, sig: x.sig } };
  });

const tgt = (n: number) => ({ downURL: "", dlFarm: "", dlPort: "", sid: "sid1", hash: `hash${n}`, itemId: "", fn: `T${n}`, ext: ".flac", sig: `s${n}` });
const rf = (n: number) => ({ path: `A - B/T${n}.flac`, size: 1000 + n, target: tgt(n) });

test("eviction: records written in one millisecond are dropped oldest first", () => {
  clock = 5000;
  for (let i = 0; i < I.MAX_RELEASE_ENTRIES + 5; i++) I.storeRelease(`emc${i}`, { name: "A - B", files: [rf(1)] }, Date.now());
  const keys = Array.from(fake.kv.keys()).filter((k) => k.startsWith("r:"));
  assert.equal(keys.length, I.MAX_RELEASE_ENTRIES);
  for (let i = 0; i < 5; i++) assert.ok(!keys.includes(`r:emc${i}`), `emc${i} is the oldest`);
  assert.ok(keys.includes(`r:emc${I.MAX_RELEASE_ENTRIES + 4}`));
});

test("eviction: search cache entries made in one millisecond are dropped oldest first", () => {
  clock = 5000;
  fake.setRoute(() => answer([]));
  for (let i = 0; i < 105; i++) search(`Word${i} Other${i}`);
  const keys = Array.from(fake.kv.keys()).filter((k) => k.startsWith("ms:"));
  assert.equal(keys.length, 100);
  for (let i = 0; i < 5; i++) assert.ok(!keys.includes(I.searchCacheKey(`Word${i} Other${i}`, false, "tester")));
  assert.ok(keys.includes(I.searchCacheKey("Word104 Other104", false, "tester")));
});

test("eviction: a rewritten record counts as newest", () => {
  clock = 5000;
  for (let i = 0; i < I.MAX_RELEASE_ENTRIES; i++) I.storeRelease(`emc${i}`, { name: "A - B", files: [rf(1)] }, Date.now());
  I.storeRelease("emc0", { name: "A - B", files: [rf(2)] }, Date.now());
  I.storeRelease("emnew", { name: "A - B", files: [rf(1)] }, Date.now());
  assert.ok(fake.kv.has("r:emc0"));
  assert.ok(!fake.kv.has("r:emc1"));
});

test("eviction: a missing index record is rebuilt once from kv.list, and the cap still holds", () => {
  clock = 5000;
  for (let i = 0; i < I.MAX_RELEASE_ENTRIES; i++) I.storeRelease(`emc${i}`, { name: "A - B", files: [rf(1)] }, 1000 + i);
  fake.kv.delete("ix:r");
  let lists = 0;
  const kv = (globalThis as any).ether.kv;
  const list = kv.list;
  kv.list = (p: string) => (lists++, list(p));
  I.storeRelease("emnew", { name: "A - B", files: [rf(1)] }, 9000);
  assert.equal(lists, 1);
  assert.equal(Array.from(fake.kv.keys()).filter((k) => k.startsWith("r:")).length, I.MAX_RELEASE_ENTRIES);
  assert.ok(!fake.kv.has("r:emc0"), "the oldest by `at` went");
  assert.ok(fake.kv.has("ix:r"));
  I.storeRelease("emnew2", { name: "A - B", files: [rf(1)] }, 9001);
  assert.equal(lists, 1, "the index is not rebuilt again");
});

test("kv cost: a search answering 100 releases with a full store lists nothing and reads no old records", () => {
  clock = 7000;
  for (let i = 0; i < I.MAX_RELEASE_ENTRIES; i++) I.storeRelease(`emold${i}`, { name: "A - B", files: [rf(1)] }, 1000 + i);
  for (let i = 0; i < 100; i++) I.storeRelease(`emx${i}`, { name: "A - B", files: [rf(1)] }, 1500 + i);
  const data: any[] = [];
  for (let i = 0; i < 100; i++) {
    data.push(row(`set${i}.par2`, `Alpha Beta Vol ${i} - [01/02] - "01 - Song.mp3" yEnc (1/9)`, "01 - Song"));
    data.push(row(`set${i}.par2`, `Alpha Beta Vol ${i} - [02/02] - "02 - Song.mp3" yEnc (1/9)`, "02 - Song"));
  }
  fake.setRoute(() => answer([]));
  search("Warm Up"); // creates the ix:ms index; rebuilding a missing one is a single list, tested above
  fake.setRoute(() => answer(data));
  fake.settings.maxReleases = 100;
  const ops = { get: 0, put: 0, delete: 0, list: 0 };
  const kv = (globalThis as any).ether.kv;
  for (const k of Object.keys(ops) as Array<keyof typeof ops>) {
    const f = kv[k];
    kv[k] = (...a: any[]) => (ops[k]++, f(...a));
  }
  const res = search("Alpha Beta");
  assert.equal(res.body.streams.length, 100);
  assert.equal(ops.list, 0);
  // worst case: cache get 1 + ms index get/put 2 + entry put 1 + ix:r get/put 2 + per release get+put 2 + deletes
  assert.ok(ops.get <= 103 && ops.put <= 204 && ops.delete <= 101, JSON.stringify(ops));
  assert.equal(Array.from(fake.kv.keys()).filter((k) => k.startsWith("r:")).length, I.MAX_RELEASE_ENTRIES);
});

test("targets: a search-cache hit does not refresh targetsAt; Open refuses a target older than 6 hours", () => {
  clock = 1_000_000;
  fake.setRoute(() => answer([row("a.par2", 'Alpha Beta - [01/02] - "01 - Song.mp3" yEnc (1/9)', "01 - Song"), row("a.par2", 'Alpha Beta - [02/02] - "02 - Song.mp3" yEnc (1/9)', "02 - Song")]));
  const id = search("Alpha Beta").body.streams[0].ether.id;
  assert.equal(JSON.parse(fake.kv.get("r:" + id) as string).targetsAt, 1_000_000);
  const n = fake.requests.length;
  clock = 1_000_000 + 3 * 60 * 1000;
  search("Alpha Beta");
  assert.equal(fake.requests.length, n, "answered from the cache");
  const rec = JSON.parse(fake.kv.get("r:" + id) as string);
  assert.equal(rec.targetsAt, 1_000_000, "a cache hit leaves targetsAt alone");
  assert.equal(rec.files[0].at, 1_000_000);
  clock = 1_000_000 + I.TARGET_MAX_AGE_MS - 1000;
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
  clock = 1_000_000 + I.TARGET_MAX_AGE_MS + 1000;
  // Open tries one refresh; an answer without the set leaves the 502 (the refresh itself is tested in local5.test.ts).
  const route = fake.requests.length;
  fake.setRoute(() => answer([]));
  const old = open(id, { fileIndex: "0" });
  assert.equal(old.status, 502);
  assert.equal(old.body.error.code, "source_unavailable");
  assert.equal(fake.requests.length, route + 1, "one refresh attempt");
  // A real answer refreshes it.
  fake.setRoute(() => answer([row("a.par2", 'Alpha Beta - [01/02] - "01 - Song.mp3" yEnc (1/9)', "01 - Song"), row("a.par2", 'Alpha Beta - [02/02] - "02 - Song.mp3" yEnc (1/9)', "02 - Song")]));
  search("Alpha Beta");
  assert.equal(fake.requests.length, route + 2);
  assert.equal(open(id, { fileIndex: "0" }).status, 200);
});

test("targets: an older cached target does not overwrite a newer stored one", () => {
  const first = I.mergeRelease(null, { name: "A - B", files: [{ ...rf(1), target: { ...tgt(1), sig: "new" } }] }, 5000, 5000);
  const second = I.mergeRelease(first, { name: "A - B", files: [{ ...rf(1), target: { ...tgt(1), sig: "old" } }] }, 6000, 4000);
  assert.equal(second.files[0].target.sig, "new");
  assert.equal(second.targetsAt, 5000);
});

test("targets: rows and answers without sid or sig are not stored as playable files", () => {
  const sub = 'Alpha Beta - [01/02] - "01 - Song.mp3" yEnc (1/9)';
  fake.setRoute(() => answer([row("a.par2", sub, "01 - Song", ".mp3", { sig: "" }), row("a.par2", sub, "02 - Song")]));
  const res = search("Alpha Beta");
  assert.equal(files(res.body.streams[0].ether.id).body.files.length, 1);
  fake.reset();
  fake.setRoute(() => answer([row("a.par2", sub, "01 - Song")], ""));
  assert.deepEqual(search("Alpha Beta").body.streams, []);
});

test("open: a stored target without sid or sig answers 502 source_unavailable", () => {
  fake.kv.set("r:emx", JSON.stringify({ name: "A - B", at: 1, targetsAt: Date.now(), files: [{ path: "A - B/T1.flac", size: 5, target: { ...tgt(1), sig: "" } }] }));
  const res = open("emx", { fileIndex: "0" });
  assert.equal(res.status, 502);
  assert.equal(res.body.error.code, "source_unavailable");
});

test("open: a file that matches nothing answers 404 even when fileIndex is valid", () => {
  fake.kv.set("r:emx", JSON.stringify({ name: "A - B", at: 1, targetsAt: Date.now(), files: [rf(1), rf(2)].map((f) => ({ ...f, at: Date.now() })) }));
  assert.equal(open("emx", { file: "A - B/Other.flac", fileIndex: "1" }).status, 404);
  assert.equal(open("emx", { file: "A - B/T2.flac", fileIndex: "0" }).status, 200);
});

test("search: size is the sum of the merged record's files", () => {
  fake.setRoute(() => answer([row("a.par2", 'Alpha Beta - [01/02] - "01 - Song.mp3" yEnc (1/9)', "01 - Song")]));
  const first = search("Alpha Beta Song");
  fake.setRoute(() => answer([row("a.par2", 'Alpha Beta - [02/02] - "02 - Song.mp3" yEnc (1/9)', "02 - Song")]));
  const second = search("Alpha Beta Other Song");
  const id = first.body.streams[0].ether.id;
  assert.equal(second.body.streams[0].ether.id, id);
  const total = files(id).body.files.reduce((n: number, f: any) => n + f.size, 0);
  assert.equal(files(id).body.files.length, 2);
  assert.equal(second.body.streams[0].ether.size, total);
  assert.ok(total > first.body.streams[0].ether.size);
});

// ── Song searches on compilations (shapes from the probe's "Radiohead Karma Police" sample) ──
const SONG_Q = "Radiohead Karma Police";
const compilation = () => [
  row("top2000.par2", '(????) [Top 2000 2011 "Top 2000 2011 MP3.part022.rar" yEnc (001/211) (0204 - Radiohead - Karma Police.mp3 AutoUnRAR)', "0204 - Radiohead - Karma Police"),
  row("top2000.par2", '(????) [Top 2000 2011 "Top 2000 2011 MP3.part023.rar" yEnc (001/211) (0205 - Muse - Starlight.mp3 AutoUnRAR)', "0205 - Muse - Starlight"),
  row("best.par2", '[Music] - [013/102] - "Radiohead - The Best Of (2CD) [FLAC].part012.rar" yEnc (001/211) (03. Karma Police.flac AutoUnRAR)', "03. Karma Police", ".flac"),
  row("best.par2", '[Music] - [014/102] - "Radiohead - The Best Of (2CD) [FLAC].part013.rar" yEnc (001/211) (04. Creep.flac AutoUnRAR)', "04. Creep", ".flac"),
  row("two.par2", 'MP3 New Albums 2025 Week 28 (I Love Music) yEnc (1/69) (01 - Radiohead - Karma Police.mp3)', "01 - Radiohead - Karma Police"),
  row("two.par2", 'MP3 New Albums 2025 Week 28 (I Love Music) yEnc (1/69) (02 - Radiohead - Karma Police (live).mp3)', "02 - Radiohead - Karma Police (live)"),
  row("single.par2", 'Radiohead - Karma Police [01/01] - "01 Karma Police.mp3" yEnc (1/9)', "01 Karma Police"),
];

test("song search: a compilation whose name does not match offers only the matching files", () => {
  const all = I.groupIntoReleases(rowsFor(compilation()), SONG_Q);
  const top = all.find((g: any) => g.key.startsWith("top2000.par2|f|"));
  assert.equal(top.name, "Radiohead - Karma Police");
  assert.equal(top.files.length, 1);
  assert.equal(top.files[0].path, "Radiohead - Karma Police/0204 - Radiohead - Karma Police.mp3");
  assert.ok(!all.some((g: any) => g.key === "top2000.par2"), "the whole set is not offered");
  assert.ok(!all.some((g: any) => g.files.some((f: any) => f.path.includes("Starlight"))));
  // Id: "em" + hash of set id + "|f|" + file hash, stable and distinct from the set's own id.
  const fileHash = top.key.split("|f|")[1];
  assert.equal(I.releaseId(top.key), I.releaseId("top2000.par2|f|" + fileHash));
  assert.notEqual(I.releaseId(top.key), I.releaseId("top2000.par2"));
  // One release per distinct matching file.
  assert.equal(all.filter((g: any) => g.key.startsWith("two.par2|f|")).length, 2);
  // The artist's album ("Radiohead - The Best Of (2CD)"): the whole set under its own name and id.
  const best = all.find((g: any) => g.key === "best.par2");
  assert.equal(best.name, "Radiohead - The Best Of (2CD) [FLAC]");
  assert.equal(best.files.length, 2);
  assert.ok(!all.some((g: any) => g.key.startsWith("best.par2|f|")));
  // Rank: name matched (>= 60 %), then whole sets, then per-file releases.
  const iSingle = all.findIndex((g: any) => g.key === "single.par2");
  const iBest = all.findIndex((g: any) => g.key === "best.par2");
  assert.ok(iSingle >= 0 && iSingle < iBest);
  for (let i = 0; i < all.length; i++) if (all[i].key.includes("|f|")) assert.ok(i > iBest);
});

test("song search: a common word, a year or a number in a compilation name is not the artist", () => {
  const cases: [string, string, string, string][] = [
    ["The Police Roxanne", "The Best Of 80s Vol 2", "01 - The Police - Roxanne", "The Police - Roxanne"],
    ["Best Of You Foo Fighters", "Top 2000 Best Songs", "0456 - Foo Fighters - Best Of You", "Foo Fighters - Best Of You"],
    ["Queen 2011 Bohemian Rhapsody", "Top 2000 2011 MP3", "0001 - Queen - Bohemian Rhapsody 2011", "Queen - Bohemian Rhapsody 2011"],
  ];
  for (const [query, setName, fn, want] of cases) {
    const rows = [
      row("comp.par2", `[01/40] - "${setName}.part01.rar" yEnc (001/211) (${fn}.mp3 AutoUnRAR)`, fn),
      row("comp.par2", `[02/40] - "${setName}.part02.rar" yEnc (001/211) (02 - Toto - Africa.mp3 AutoUnRAR)`, "02 - Toto - Africa"),
      row("comp.par2", `[03/40] - "${setName}.part03.rar" yEnc (001/211) (03 - Muse - Starlight.mp3 AutoUnRAR)`, "03 - Muse - Starlight"),
    ];
    const all = I.groupIntoReleases(rowsFor(rows), query);
    assert.ok(!all.some((g: any) => g.key === "comp.par2"), `${query}: the whole compilation is not offered`);
    assert.equal(all.length, 1, query);
    assert.equal(all[0].name, want);
    assert.equal(all[0].files.length, 1);
  }
});

test("song search: a compilation whose files do not hold 60 % of the query words is dropped", () => {
  const rows = [row("c.par2", 'Top 2000 2011 MP3 yEnc (1/9) (0204 - Radiohead - Creep.mp3)', "0204 - Radiohead - Creep"), row("c.par2", 'Top 2000 2011 MP3 yEnc (1/9) (0205 - Radiohead - Airbag.mp3)', "0205 - Radiohead - Airbag")];
  assert.deepEqual(I.groupIntoReleases(rowsFor(rows), SONG_Q), []);
});

test("song search: the file release is opened through search, files and open", () => {
  fake.setRoute(() => answer(compilation()));
  const res = search(SONG_Q);
  const s = res.body.streams.find((x: any) => x.title === "Radiohead - Karma Police" && x.ether.size < 11_000_000 && x.ether.size > 10_000_000);
  assert.ok(s);
  const list = files(s.ether.id).body.files;
  assert.equal(list.length, 1);
  assert.equal(open(s.ether.id, { file: list[0].path }).status, 200);
});

test("fileStem: strips leading track numbering and the extension", () => {
  assert.equal(I.fileStem("0204 - Radiohead - Karma Police"), "Radiohead - Karma Police");
  assert.equal(I.fileStem("03. Karma Police"), "Karma Police");
  assert.equal(I.fileStem("1-03 Creep.flac"), "Creep");
  assert.equal(I.fileStem("2Pac - Changes"), "2Pac - Changes");
  assert.equal(I.fileStem("1979 - Smashing Pumpkins", ["1979"]), "1979 - Smashing Pumpkins");
});

// ── Names from the real probe subject shapes ──
test("naming: AutoUnRAR subject from the probe row gives the archive name", () => {
  const subject = "Radiohead- OK Computer '0902/24] - \"Radiohead- OK Computer '09.part01.rar\" yEnc (001/201) (.No Surprises.flac AutoUnRAR)";
  const all = I.groupIntoReleases(rowsFor([row("540add.par2", subject, ".No Surprises", ".flac")]), "Radiohead OK Computer");
  assert.equal(all.length, 1);
  assert.match(all[0].name, /^Radiohead- OK Computer '09/);
});

test("naming: scene-style head keeps artist and album", () => {
  const subject = '[140066]-[#altbin@EFNet]-[Full]-[Radiohead-OK_Computer-1997-FaiLED_INT]-[00/20] - "01-radiohead-airbag.mp3" yEnc (1/52)';
  const all = I.groupIntoReleases(rowsFor([row("scene.par2", subject, "01-radiohead-airbag"), row("scene.par2", subject, "02-radiohead-paranoid_android")]), "Radiohead OK Computer");
  assert.equal(all.length, 1);
  assert.match(all[0].name, /Radiohead-OK Computer-1997/);
});

test("naming: a subject that starts with the quote falls back to the file names, never an empty name", () => {
  const subj = (n: string) => `"${n}.flac" yEnc (1/131)`;
  const fns = ["01 - Radiohead - Airbag", "02 - Radiohead - Paranoid Android"];
  const all = I.groupIntoReleases(rowsFor(fns.map((f) => row("q.par2", subj(f), f, ".flac"))), "Radiohead Airbag");
  assert.ok(all.length >= 1);
  for (const g of all) assert.ok(g.name.trim().length > 2 && !g.name.includes("Easynews audio"));
});

test("naming: a subject of only counters falls back to the common file name prefix", () => {
  const fns = ["Radiohead OK Computer 01 Airbag", "Radiohead OK Computer 02 Paranoid Android"];
  const all = I.groupIntoReleases(rowsFor(fns.map((f, i) => row("c.par2", `[0${i + 1}/12] - "${f}.wav" yEnc (1/131)`, f, ".wav"))), "Radiohead OK Computer");
  assert.equal(all.length, 1);
  assert.equal(all[0].name, "Radiohead OK Computer");
});

test("naming: a set without any usable name is dropped", () => {
  const all = I.groupIntoReleases(rowsFor([row("n.par2", '[01/12] - "..flac" yEnc', "..", ".flac"), row("n.par2", '[02/12] - "-.flac" yEnc', "-", ".flac")]), "Radiohead OK Computer");
  assert.deepEqual(all, []);
});

// ── URL encoding and secrets ──
test("download URL: file names with space, &, #, quotes and non-ASCII are percent-encoded", () => {
  const cases = ["Björk - Jóga & Co #1", 'He said "hi" & left', "Café del Mar 100% (live)", "A+B=C?", "Don't Stop"];
  for (const fn of cases) {
    const url: string = I.buildDownloadUrl({ downURL: "", dlFarm: "", dlPort: "", sid: "sid a&b", hash: "abc", itemId: "i01", fn, ext: ".flac", sig: "s=g#1" });
    const path = url.split("?")[0];
    assert.ok(!/[ "#&?+=%]/.test(path.slice("https://members.easynews.com/dl/auto/443/".length).replace(/%[0-9A-F]{2}/g, "").replace("/", "")) , path);
    assert.ok(path.endsWith("/" + encodeURIComponent(fn + ".flac")), path);
    assert.equal(decodeURIComponent(path.split("/").pop() as string), fn + ".flac");
    assert.equal(url.split("?")[1], `sid=${encodeURIComponent("sid a&b")}&sig=${encodeURIComponent("s=g#1")}`);
  }
  assert.match(I.buildDownloadUrl({ downURL: "", dlFarm: "", dlPort: "", sid: "s", hash: "abc", itemId: "", fn: "a b&c#d\"e é", ext: ".mp3", sig: "g" }), /\/a%20b%26c%23d%22e%20%C3%A9\.mp3\?/);
});

test("secrets: the password and the Authorization value reach no KV value, log call or search/files answer", () => {
  const password = "pw-secret-9f3a";
  const f = installFakeEther({ password, route: () => answer([row("a.par2", 'Alpha Beta - [01/02] - "01 - Song.mp3" yEnc (1/9)', "01 - Song"), row("a.par2", 'Alpha Beta - [02/02] - "02 - Song.mp3" yEnc (1/9)', "02 - Song")]) });
  const logs: string[] = [];
  const spy = (...a: unknown[]) => void logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  const origConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
  Object.assign(console, { log: spy, warn: spy, error: spy, info: spy, debug: spy });
  (globalThis as any).ether.log = new Proxy({}, { get: () => spy });
  let answers: string;
  let auth = "";
  try {
    const s = search("Alpha Beta");
    const id = s.body.streams[0].ether.id;
    const l = files(id);
    const o = open(id, { fileIndex: "0" });
    auth = o.body.headers.Authorization;
    assert.equal(auth, "Basic " + I.base64EncodeUtf8("tester:" + password));
    answers = JSON.stringify([s, l]);
    search("Alpha Beta");
    plugin.handle({ method: "GET", path: "/ether/health" });
    plugin.handle({ method: "GET", path: "/ether/test" });
  } finally {
    Object.assign(console, origConsole);
    delete (globalThis as any).ether.log;
  }
  const b64 = auth.slice("Basic ".length);
  const hay = [...f.kv.values(), ...logs, answers, ...f.requests.map((r) => JSON.stringify(r.url))];
  for (const h of hay) {
    assert.ok(!h.includes(password), "password");
    assert.ok(!h.includes(b64) && !h.includes(auth), "authorization");
  }
});

// ── Index drift ──
test("index: a record written without an index entry is evicted first after the reconcile", () => {
  clock = 5000;
  for (let i = 0; i < 10; i++) I.storeRelease(`emc${i}`, { name: "A - B", files: [rf(1)] }, 1000 + i);
  // A stray record the index does not know (a failed index save), older than all of them.
  fake.kv.set("r:emstray", JSON.stringify({ name: "A - B", files: [], at: 1 }));
  const ixRec = JSON.parse(fake.kv.get("ix:r") as string);
  ixRec.loads = 49;
  fake.kv.set("ix:r", JSON.stringify(ixRec));
  const ix = I.loadIndex("r"); // the 50th load lists the prefix
  assert.equal(ix.keys[0], "r:emstray");
  assert.equal(ix.keys.length, 11);
  I.touchIndex(ix, "r:emnew", 11);
  assert.ok(!fake.kv.has("r:emstray"), "the stray record went first");
});

test("index: the reconcile also drops entries whose record is gone and counts loads in the index record", () => {
  I.storeRelease("ema", { name: "A - B", files: [rf(1)] }, 1);
  I.storeRelease("emb", { name: "A - B", files: [rf(1)] }, 2);
  fake.kv.delete("r:ema");
  assert.equal(JSON.parse(fake.kv.get("ix:r") as string).loads, 1);
  const ixRec = JSON.parse(fake.kv.get("ix:r") as string);
  ixRec.loads = 49;
  fake.kv.set("ix:r", JSON.stringify(ixRec));
  assert.deepEqual(I.loadIndex("r").keys, ["r:emb"]);
});

test("index: the index is written before the records", () => {
  const order: string[] = [];
  const kv = (globalThis as any).ether.kv;
  const put = kv.put;
  kv.put = (k: string, v: string) => (order.push(k), put(k, v));
  I.storeRelease("emq", { name: "A - B", files: [rf(1)] }, 1);
  assert.deepEqual(order, ["ix:r", "r:emq"]);
});

test("index: a save that throws once does not lose later eviction", () => {
  clock = 5000;
  const kv = (globalThis as any).ether.kv;
  const put = kv.put;
  let failed = false;
  kv.put = (k: string, v: string) => {
    if (k === "ix:r" && !failed) {
      failed = true;
      throw new Error("quota");
    }
    return put(k, v);
  };
  for (let i = 0; i < I.MAX_RELEASE_ENTRIES + 20; i++) I.storeRelease(`emc${i}`, { name: "A - B", files: [rf(1)] }, 1000 + i);
  assert.ok(failed);
  // The record whose index save failed is picked up by the reconcile; the cap holds after it.
  const ixRec = JSON.parse(fake.kv.get("ix:r") as string);
  ixRec.loads = 49;
  fake.kv.set("ix:r", JSON.stringify(ixRec));
  I.storeRelease("emlast", { name: "A - B", files: [rf(1)] }, 9999);
  assert.equal(Array.from(fake.kv.keys()).filter((k) => k.startsWith("r:")).length, I.MAX_RELEASE_ENTRIES);
  assert.ok(fake.kv.has("r:emlast"));
});

test("index: a delete that throws keeps the key indexed", () => {
  const ix = { name: "r", next: 4, keys: ["r:a", "r:b", "r:c"], loads: 0, dirty: false };
  for (const k of ix.keys) fake.kv.set(k, "{}");
  const kv = (globalThis as any).ether.kv;
  const del = kv.delete;
  kv.delete = (k: string) => {
    if (k === "r:a") throw new Error("busy");
    return del(k);
  };
  I.touchIndex(ix, "r:d", 3);
  assert.ok(ix.keys.includes("r:a"), "still indexed");
  assert.ok(!ix.keys.includes("r:b"), "the next oldest went instead");
  assert.ok(fake.kv.has("r:a") && !fake.kv.has("r:b"));
});

test("index: overlapping searches end with every record indexed after the next reconcile", () => {
  clock = 5000;
  const mk = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i}`);
  // Search A and B both load the same index; B saves, then A saves its stale copy over it.
  const a = I.loadIndex("r");
  const b = I.loadIndex("r");
  for (const id of mk("ema", 5)) { I.touchIndex(a, "r:" + id, 300); fake.kv.set("r:" + id, "{}"); }
  I.saveIndex(a);
  for (const id of mk("emb", 5)) { I.touchIndex(b, "r:" + id, 300); fake.kv.set("r:" + id, "{}"); }
  I.saveIndex(b); // overwrites A's entries
  const rec = JSON.parse(fake.kv.get("ix:r") as string);
  assert.equal(rec.keys.length, 5);
  rec.loads = 49;
  fake.kv.set("ix:r", JSON.stringify(rec));
  const after = I.loadIndex("r");
  assert.equal(after.keys.length, 10);
  for (const id of [...mk("ema", 5), ...mk("emb", 5)]) assert.ok(after.keys.includes("r:" + id));
});

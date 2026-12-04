// M2: grouping of the fixture cases, search calls, cache, id stability, merge, round trip.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { installFakeEther } from "./helpers/fake-ether.ts";
import type { FakeEther, FakeRequest } from "./helpers/fake-ether.ts";
import { PLUGIN_PATH } from "./helpers/plugin-path.ts";

const plugin = await import(PLUGIN_PATH);
const I = plugin._internals;

const fixtureText = (n: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${n}.json`, import.meta.url)), "utf8");
const fixture = (n: string) => JSON.parse(fixtureText(n));
const rowsOf = (n: string) => {
  const p = I.parseEasynewsJson(fixtureText(n));
  return p.rows.map((r: any) => ({ ...r, target: { downURL: p.downURL, dlFarm: p.dlFarm, dlPort: p.dlPort, sid: p.sid, hash: r.hash, itemId: r.itemId, fn: r.fn, ext: r.ext, sig: r.sig } }));
};
const group = (names: string[], query: string, allow = false) => I.groupIntoReleases(names.flatMap(rowsOf), query, allow);
const ALBUM = ["album-page1", "album-page2"];

let fake: FakeEther;
beforeEach(() => {
  fake = installFakeEther({ route: () => undefined });
  fake.reset();
});

const page = (req: FakeRequest) => Number(new URL(req.url).searchParams.get("pno") || "1");
const albumRoute = (req: FakeRequest) => ({ status: 200, body: fixtureText(page(req) === 1 ? "album-page1" : "album-page2") });
const search = (query: string) => plugin.handle({ method: "GET", path: "/ether/search", query: { query, category: "3000" } });

test("parse: keeps setid, subject, poster, size, sig, id and hash of object rows", () => {
  const p = I.parseEasynewsJson(fixtureText("album-page1"));
  const r = p.rows.find((x: any) => x.fn === "01 - Opening Lights");
  assert.equal(r.setid, "a1a1a1a1.par2");
  assert.equal(r.ext, ".flac");
  assert.match(r.sig, /^sig-/);
  assert.match(r.itemId, /^i0/);
  assert.equal(r.hash.length, 40);
  assert.ok(r.size > 1e7);
  assert.ok(r.subject.includes("Nova Quartet") && r.poster.includes("alpha"));
  assert.equal(p.sid, "sid-test-1");
  assert.equal(p.downURL, "");
});

test("buildDownloadUrl: no downURL gives the /dl/auto/443/ form from sid and sig", () => {
  const [r] = rowsOf("album-page1");
  const url = I.buildDownloadUrl(r.target);
  const enc = encodeURIComponent;
  assert.equal(url, `https://members.easynews.com/dl/auto/443/${enc(r.hash + r.itemId + r.ext)}/${enc(r.fn + r.ext)}?sid=sid-test-1&sig=${enc(r.sig)}`);
  assert.match(url, /^https:\/\/members\.easynews\.com\/dl\/auto\/443\/[0-9a-f]{40}i0[0-9a-f]{2}\.flac\//);
  // A hash that already ends with the id gets no second id.
  const t = { ...r.target, hash: "abc" + r.itemId, sig: "x" };
  assert.match(I.buildDownloadUrl(t), /\/dl\/auto\/443\/abci0..\.flac\//);
});

test("group: the album split over two pages is one set, 12 tracks in track order", () => {
  const all = group(ALBUM, "Nova Quartet Silver Lanes");
  const a = all.find((g: any) => g.key === "a1a1a1a1.par2");
  assert.equal(a.name, "Nova Quartet - Silver Lanes (2019) [FLAC]");
  assert.equal(a.files.length, 12);
  assert.deepEqual(a.files.map((f: any) => f.path.split("/")[1].slice(0, 2)), Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, "0")));
  assert.equal(a.files[0].path, `${a.name}/01 - Opening Lights.flac`);
  const raw = fixture("album-page1").data.find((r: any) => r.fn === "03 - Paper Kites");
  assert.equal(a.files[2].size, raw.size);
});

test("group: the same album from another poster is its own release, name from the subject head", () => {
  const all = group(ALBUM, "Nova Quartet Silver Lanes");
  const b = all.find((g: any) => g.key === "b2b2b2b2.par2");
  assert.equal(b.files.length, 12);
  assert.equal(b.name, "Nova Quartet-Silver Lanes-2019-MP3");
  assert.notEqual(I.releaseId("a1a1a1a1.par2"), I.releaseId("b2b2b2b2.par2"));
});

test("group: a search for 'Nova Quartet Silver Lanes' ranks the album sets above the compilation", () => {
  const all = group(ALBUM, "Nova Quartet Silver Lanes");
  // The compilation's name does not match: only its file "Nova Quartet - Silver Lanes" is offered, last.
  assert.deepEqual(all.slice(0, 2).map((g: any) => g.key), ["a1a1a1a1.par2", "b2b2b2b2.par2"]);
  assert.equal(all.length, 3);
  assert.ok(all[2].key.startsWith("c3c3c3c3.par2|f|"));
  assert.equal(all[2].name, "Nova Quartet - Silver Lanes");
  assert.equal(all[2].files.length, 1);
});

test("group: a song query returns the album set that holds the song, ahead of the compilation", () => {
  const all = group(ALBUM, "Nova Quartet Glass Harbor");
  assert.equal(all[0].key, "a1a1a1a1.par2");
  assert.ok(all[0].files.some((f: any) => f.path.endsWith("/04 - Glass Harbor.flac")));
  assert.ok(all.some((g: any) => g.key.startsWith("c3c3c3c3.par2|f|")));
  assert.ok(!all.some((g: any) => g.key === "c3c3c3c3.par2"), "the whole compilation is not offered");
});

test("group: a set that holds too few query words is dropped", () => {
  assert.deepEqual(group(ALBUM, "Nova Quartet Unknown Words Here"), []);
  assert.deepEqual(group(ALBUM, "x"), []);
});

test("group: AutoUnRAR rows are named from the quoted archive, partNN.rar and underscores removed", () => {
  const all = group(["variety"], "Echo Fields Paper Moons");
  assert.equal(all.length, 1);
  assert.equal(all[0].name, "Echo Fields - Paper Moons");
  assert.equal(all[0].files.length, 4);
  assert.equal(all[0].files[0].path, "Echo Fields - Paper Moons/01 - Dust Bells.mp3");
});

test("group: a 2-disc album is ordered by disc then track, the .m3u is dropped", () => {
  const all = group(["variety"], "Marble Orchard Long Winter");
  assert.equal(all.length, 1, "the album image set is dropped");
  assert.deepEqual(all[0].files.map((f: any) => f.path.split("/")[1]), ["1-01 Snow.flac", "1-02 Frost.flac", "2-01 Thaw.flac", "2-02 Melt.flac"]);
});

test("discTrack: the file name forms from the plan", () => {
  const d = I.discTrack;
  assert.deepEqual(d("01 - x"), { disc: 1, track: 1 });
  assert.deepEqual(d("01-x"), { disc: 1, track: 1 });
  assert.deepEqual(d("1-03 x"), { disc: 1, track: 3 });
  assert.deepEqual(d("2-03 x"), { disc: 2, track: 3 });
  assert.deepEqual(d("0204 - x"), { disc: 2, track: 4 });
  assert.deepEqual(d("CD2/03 x"), { disc: 2, track: 3 });
  assert.equal(d("No number").track, 1e6);
});

test("group: passworded rows are dropped unless allowed", () => {
  assert.deepEqual(group(["variety"], "Pale Hills Kite Season"), []);
  const on = group(["variety"], "Pale Hills Kite Season", true);
  assert.equal(on.length, 1);
  assert.equal(on[0].files.length, 3);
});

test("group: an album image (one FLAC over 150 MiB) is dropped", () => {
  assert.ok(!group(["variety"], "Marble Orchard Long Winter").some((g: any) => g.name.includes("image")));
});

test("group: rows without a set id group by poster and subject stem", () => {
  const all = group(["variety"], "Rare Birds Morning Radio");
  assert.equal(all.length, 1);
  assert.equal(all[0].name, "Rare Birds - Morning Radio");
  assert.equal(all[0].files.length, 3);
  assert.match(all[0].key, /^x\|solo@example\.test/);
});

test("group: duplicates, tiny files and virus rows are dropped inside a set", () => {
  const all = group(["variety"], "Tin Parade Small Hours");
  assert.equal(all.length, 1);
  assert.deepEqual(all[0].files.map((f: any) => f.path.split("/")[1]), ["01 - Lamp.mp3", "02 - Clock.mp3", "03 - Door.mp3"]);
});

test("search: page 1 only when numPages is 1; AUDIO and pby=100 are sent", () => {
  fake.setRoute(() => ({ status: 200, body: fixtureText("variety") }));
  const res = search("Tin Parade Small Hours");
  assert.equal(res.status, 200);
  assert.equal(res.body.streams.length, 1);
  assert.equal(fake.requests.length, 1);
  const u = new URL(fake.requests[0].url);
  assert.equal(u.searchParams.get("fty[]"), "AUDIO");
  assert.equal(u.searchParams.get("pby"), "100");
  assert.equal(u.searchParams.get("pno"), "1");
});

test("search: numPages 2 asks page 2 only; numPages 7 asks pages 2 to 4", () => {
  fake.setRoute(albumRoute);
  search("Nova Quartet Silver Lanes");
  assert.deepEqual(fake.requests.map(page), [1, 2]);
  fake.reset();
  fake.setRoute((req) => ({ status: 200, body: JSON.stringify({ ...fixture("variety"), numPages: 7, data: [] }) }));
  search("Nova Quartet Other");
  assert.deepEqual(fake.requests.map(page), [1, 2, 3, 4]);
});


test("search: a failed extra page keeps the rest", () => {
  fake.setRoute((req) => (page(req) === 1 ? albumRoute(req) : { status: 500, body: "" }));
  const res = search("Nova Quartet Silver Lanes");
  assert.equal(res.status, 200);
  assert.ok(res.body.streams.length >= 1);
});

test("search: answers up to maxReleases lazy streams with name, size and stable ids", () => {
  fake.setRoute(albumRoute);
  const res = search("Nova Quartet Silver Lanes");
  assert.deepEqual(res.body.streams.slice(0, 2).map((s: any) => s.ether.id), ["a1a1a1a1.par2", "b2b2b2b2.par2"].map((k) => I.releaseId(k)));
  assert.equal(res.body.streams.length, 3);
  const s = res.body.streams[0];
  assert.equal(s.name, "Easynews");
  assert.equal(s.title, "Nova Quartet - Silver Lanes (2019) [FLAC]");
  assert.equal(s.ether.lazy, true);
  assert.equal(s.ether.releaseName, s.title);
  const sum = fixture("album-page1").data.concat(fixture("album-page2").data).filter((r: any) => r.setid === "a1a1a1a1.par2").reduce((n: number, r: any) => n + r.size, 0);
  assert.equal(s.ether.size, sum);
  fake.settings.maxReleases = 2;
  fake.kv.clear();
  assert.equal(search("Nova Quartet Silver Lanes").body.streams.length, 2);
  // The same search later gives the same ids.
  fake.kv.clear();
  assert.deepEqual(search("Nova Quartet Silver Lanes").body.streams.map((x: any) => x.ether.id), res.body.streams.slice(0, 2).map((x: any) => x.ether.id));
});

test("search -> files -> open round trip", () => {
  fake.setRoute(albumRoute);
  const id = search("Nova Quartet Silver Lanes").body.streams[0].ether.id;
  const files = plugin.handle({ method: "GET", path: `/ether/files/${id}` });
  assert.equal(files.status, 200);
  assert.equal(files.body.files.length, 12);
  const before = fake.requests.length;
  const res = plugin.handle({ method: "GET", path: `/ether/open/${id}`, query: { fileIndex: "3" } });
  assert.equal(res.status, 200);
  const raw = fixture("album-page1").data.concat(fixture("album-page2").data).find((r: any) => r.fn === "04 - Glass Harbor" && r.setid === "a1a1a1a1.par2");
  assert.ok(res.body.url.startsWith("https://members.easynews.com/dl/auto/443/" + encodeURIComponent(raw.hash + raw.id + raw.extension)));
  assert.ok(res.body.url.endsWith(`sid=sid-test-1&sig=${raw.sig}`));
  assert.equal(fake.requests.length, before);
  const byPath = plugin.handle({ method: "GET", path: `/ether/open/${id}`, query: { file: files.body.files[3].path } });
  assert.equal(byPath.body.url, res.body.url);
});

test("search: a repeat within 5 minutes is answered from the cache without HTTP", () => {
  fake.setRoute(albumRoute);
  const first = search("Nova Quartet Silver Lanes");
  const n = fake.requests.length;
  const again = search("nova quartet  silver lanes");
  assert.equal(fake.requests.length, n);
  assert.deepEqual(again.body, first.body);
  const key = Array.from(fake.kv.keys()).find((k) => k.startsWith("ms:")) as string;
  const rec = JSON.parse(fake.kv.get(key) as string);
  rec.at -= 6 * 60 * 1000;
  fake.kv.set(key, JSON.stringify(rec));
  search("Nova Quartet Silver Lanes");
  assert.ok(fake.requests.length > n, "an expired entry searches again");
});

test("search: album search then song search for one set keeps the earlier file positions", () => {
  // The first search sees only tracks 1 to 7 of the album (page 1 with numPages 1).
  fake.setRoute(() => ({ status: 200, body: JSON.stringify({ ...fixture("album-page1"), numPages: 1 }) }));
  const first = search("Nova Quartet Silver Lanes");
  const id = first.body.streams[0].ether.id;
  assert.equal(id, I.releaseId("a1a1a1a1.par2"));
  const list1 = plugin.handle({ method: "GET", path: `/ether/files/${id}` }).body.files;
  assert.equal(list1.length, 7);
  const url1 = plugin.handle({ method: "GET", path: `/ether/open/${id}`, query: { fileIndex: "3" } }).body.url;

  // The song search returns tracks 4 and 10 with fresh signatures.
  fake.setRoute(() => ({ status: 200, body: fixtureText("song-rows") }));
  const second = search("Nova Quartet Winter Signal");
  assert.equal(second.body.streams[0].ether.id, id);
  const list2 = plugin.handle({ method: "GET", path: `/ether/files/${id}` }).body.files;
  assert.deepEqual(list2.slice(0, 7).map((f: any) => f.path), list1.map((f: any) => f.path));
  assert.equal(list2.length, 8);
  assert.ok(list2[7].path.endsWith("/10 - Winter Signal.flac"));
  const url2 = plugin.handle({ method: "GET", path: `/ether/open/${id}`, query: { fileIndex: "3" } }).body.url;
  const song = fixture("song-rows").data.find((r: any) => r.fn === "04 - Glass Harbor");
  assert.ok(url2.includes(encodeURIComponent(song.hash + song.id + ".flac")), "fileIndex 3 is still track 4, with its fresh target");
  assert.ok(url2.endsWith(`sig=${song.sig}`));
  assert.notEqual(url1, url2);
});

test("caps: search cache keeps 100 entries and drops the oldest", () => {
  fake.setRoute(() => ({ status: 200, body: JSON.stringify({ data: [], sid: "s", numPages: 1 }) }));
  for (let i = 0; i < 105; i++) search(`Word${i} Other${i}`);
  const keys = Array.from(fake.kv.keys()).filter((k) => k.startsWith("ms:"));
  assert.equal(keys.length, 100);
  assert.ok(keys.includes(I.searchCacheKey("Word104 Other104", false, "tester")));
  assert.ok(!keys.includes(I.searchCacheKey("Word0 Other0", false, "tester")));
});

test("search: extra pages are skipped when under 5 s of the call budget remain", () => {
  const f = installFakeEther({ route: albumRoute, limits: { deadline: "6s" } });
  const res = search("Nova Quartet Silver Lanes");
  assert.equal(res.status, 200);
  assert.deepEqual(f.requests.map(page), [1]);
});

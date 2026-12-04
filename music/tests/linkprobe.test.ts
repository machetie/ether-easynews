// local.10: the link-lifetime probe route.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installFakeEther } from "./helpers/fake-ether.ts";
import type { FakeEther, FakeRequest, FakeResponse } from "./helpers/fake-ether.ts";
import { PLUGIN_PATH } from "./helpers/plugin-path.ts";

const plugin = await import(PLUGIN_PATH);
const I = plugin._internals;

const realNow = Date.now;
let clock: number | null = null;
Date.now = () => (clock === null ? realNow() : clock);

const MIN = 60_000;
const T0 = 10_000_000_000;
let fake: FakeEther;
let reply: (req: FakeRequest) => FakeResponse;
let logs: string[];

beforeEach(() => {
  clock = T0;
  reply = () => ({ status: 206 });
  fake = installFakeEther({ route: (r) => reply(r) });
  fake.reset();
  logs = [];
  (globalThis as any).ether.log = (_l: string, m: string) => void logs.push(m);
});
afterEach(() => {
  clock = null;
});

const probe = () => plugin.handle({ method: "POST", path: "/ether/linkprobe" });
const tgt = (n: number) => ({ downURL: "", dlFarm: "", dlPort: "", sid: "sid" + n, hash: `hash${n}`, itemId: "", fn: `T${n}`, ext: ".flac", sig: `s${n}` });
const rf = (n: number, name = "A - B") => ({ path: `${name}/T${n}.flac`, size: 1000 + n, target: tgt(n) });
const state = () => JSON.parse(fake.kv.get("lp:state") as string);

test("adoption: fresh complete targets only, one per release, at most 4", () => {
  I.storeRelease("emold", { name: "Old", files: [rf(9, "Old")] }, T0 - 60 * MIN);
  I.storeRelease("emincomplete", { name: "Inc", files: [{ ...rf(8, "Inc"), target: { ...tgt(8), sig: "" } }] }, T0 - MIN);
  for (let i = 0; i < 6; i++) I.storeRelease("emr" + i, { name: "R" + i, files: [rf(i, "R" + i), rf(i + 10, "R" + i)] }, T0 - MIN);
  const res = probe();
  assert.deepEqual(res.body, { status: "ok", probes: 4, active: 4 });
  const s = state();
  assert.equal(s.probes.length, 4);
  assert.equal(new Set(s.probes.map((p: any) => p.id)).size, 4);
  assert.ok(s.probes.every((p: any) => p.id.startsWith("emr")));
  assert.equal(fake.requests.length, 4);
  assert.equal(fake.requests[0].headers?.Range, "bytes=0-1023");
  assert.ok(fake.requests[0].headers?.Authorization);
});

test("adoption: skipped when the target is older than 20 min, and after 2 h", () => {
  I.storeRelease("emaged", { name: "Aged", files: [rf(1, "Aged")] }, T0 - 21 * MIN);
  probe();
  assert.equal(state().probes.length, 0);
  clock = T0 + 3 * 60 * MIN;
  I.storeRelease("emlate", { name: "Late", files: [rf(2, "Late")] }, clock);
  probe();
  assert.equal(state().probes.length, 0);
});

test("frozen target: refreshing the record does not change the probe", () => {
  I.storeRelease("emf", { name: "F", files: [rf(1, "F")] }, T0 - MIN);
  probe();
  clock = T0 + 15 * MIN;
  I.storeRelease("emf", { name: "F", files: [{ ...rf(1, "F"), target: { ...tgt(1), sig: "fresh" } }] }, clock);
  probe();
  assert.equal(state().probes[0].target.sig, "s1");
  assert.ok(fake.requests[1].url.includes("sig=s1"));
});

function oneProbe() {
  I.storeRelease("emp", { name: "P", files: [rf(1, "P")] }, T0 - MIN);
  probe();
}
const step = (min: number) => {
  clock = T0 + min * MIN;
  return probe();
};

test("statuses: 206 ok, 200 html fail, 403 fail, throw fail", () => {
  oneProbe();
  assert.equal(state().probes[0].lastOkAge, 1);
  assert.equal(state().probes[0].fails, 0);
  reply = () => ({ status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  step(15);
  assert.equal(state().probes[0].fails, 1);
  reply = () => ({ status: 200, headers: { "content-type": "audio/flac" } });
  step(30);
  assert.equal(state().probes[0].fails, 0);
  reply = () => ({ status: 403 });
  step(45);
  assert.equal(state().probes[0].fails, 1);
  reply = () => {
    throw new Error("boom");
  };
  const res = step(60);
  const p = state().probes[0];
  assert.equal(p.statuses.at(-1)[1], "err");
  assert.equal(p.done, true);
  assert.equal(res.body.active, 0);
});

test("two consecutive fails finish the probe with firstFail and lastOk", () => {
  oneProbe();
  step(15);
  reply = () => ({ status: 403 });
  step(30);
  step(45);
  const p = state().probes[0];
  assert.equal(p.done, true);
  assert.equal(p.lastOkAge, 16);
  assert.equal(p.firstFailAge, 31);
  assert.ok(logs.some((l) => l === "linkprobe done emp lastOk=16m firstFail=31m"));
  assert.ok(logs.some((l) => l.startsWith("linkprobe emp age=31m status=403 fail")));
  const n = fake.requests.length;
  step(60);
  assert.equal(fake.requests.length, n);
});

test("age over 30 h while still ok: done, alive", () => {
  oneProbe();
  step(31 * 60);
  const p = state().probes[0];
  assert.equal(p.done, true);
  assert.ok(logs.some((l) => l.includes("linkprobe done emp") && l.includes("alive>30h")));
});

test("no login: answers no_login, no HTTP call, no state", () => {
  fake = installFakeEther({ route: () => ({ status: 206 }), password: "" });
  fake.reset();
  const res = probe();
  assert.deepEqual(res.body, { status: "no_login" });
  assert.equal(fake.requests.length, 0);
  assert.equal(fake.kv.has("lp:state"), false);
});

test("a throwing kv.put does not throw out of the route", () => {
  I.storeRelease("emk", { name: "K", files: [rf(1, "K")] }, T0 - MIN);
  (globalThis as any).ether.kv.put = () => {
    throw new Error("quota");
  };
  const res = probe();
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "ok");
});

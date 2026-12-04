// An in-memory fake of the `ether` host global that src/plugin.ts talks to.
// Nothing here touches the network: a request that no route answers throws.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type FakeRequest = {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};
export type FakeResponse = { status: number; headers?: Record<string, string>; body?: string };
export type Route = (req: FakeRequest) => FakeResponse | undefined;

export type FakeEtherOptions = {
  // Answers every http.fetch / http.fetchMany request. Return undefined (or
  // throw) for a request the test did not expect.
  route?: Route;
  // "flat": fetchMany entries are {status, headers, body}.
  // "nested": entries are {response: {status, headers, body}} (older hosts).
  fetchManyShape?: "flat" | "nested";
  // Overrides on top of the schema defaults plus username "tester" and vetOpenLinks false (vet tests switch it on).
  settings?: Record<string, unknown>;
  password?: string;
  limits?: Record<string, unknown>;
};

export type FakeEther = {
  kv: Map<string, string>;
  // Every request seen by http.fetch / http.fetchMany, in order.
  requests: FakeRequest[];
  settings: Record<string, unknown>;
  // Replace the router between calls.
  setRoute(route: Route | undefined): void;
  // Forget recorded requests and stored kv entries.
  reset(): void;
};

// The Error the host throws when a call fails, e.g. hostFault("timeout", "host call timed out").
export function hostFault(code: string, message: string): Error {
  const e = new Error(`__ETHER_FAULT__${JSON.stringify({ code, message })}`);
  (e as any).code = code;
  return e;
}

function schemaDefaults(): Record<string, unknown> {
  const path = fileURLToPath(new URL("../../settings.schema.json", import.meta.url));
  const schema = JSON.parse(readFileSync(path, "utf8"));
  const out: Record<string, unknown> = {};
  for (const f of schema.fields || []) {
    if (f.kind !== "secret" && f.default !== undefined) out[f.key] = f.default;
  }
  return out;
}

export function installFakeEther(opts: FakeEtherOptions = {}): FakeEther {
  let route = opts.route;
  const shape = opts.fetchManyShape ?? "flat";
  const kv = new Map<string, string>();
  const requests: FakeRequest[] = [];
  const settings: Record<string, unknown> = { ...schemaDefaults(), username: "tester", vetOpenLinks: false, ...(opts.settings || {}) };

  const answer = (req: FakeRequest): FakeResponse => {
    requests.push(req);
    const res = route ? route(req) : undefined;
    if (!res) throw new Error(`unrouted request: ${req.method || "GET"} ${req.url}`);
    return { headers: {}, body: "", ...res };
  };

  (globalThis as any).ether = {
    http: {
      fetch: (req: FakeRequest) => answer(req),
      fetchMany: (reqs: FakeRequest[]) =>
        reqs.map((r) => {
          try {
            const res = answer(r);
            return shape === "nested" ? { response: res } : res;
          } catch (e) {
            return { error: String((e as Error)?.message || e) };
          }
        }),
    },
    kv: {
      get: (k: string) => (kv.has(k) ? (kv.get(k) as string) : null),
      put: (k: string, v: string) => void kv.set(k, v),
      delete: (k: string) => void kv.delete(k),
      // Keys with the prefix in alphabetical order, like the real host. The
      // stream-link eviction bug only shows with this ordering (not insertion order).
      list: (prefix = "") => Array.from(kv.keys()).filter((k) => k.startsWith(prefix)).sort(),
    },
    runtime: { limits: () => ({ deadline: "15s", ...(opts.limits || {}) }) },
    settings: { get: () => ({ ...settings }) },
    secret: { get: (name: string) => (name === "password" ? (opts.password ?? "test-password") : "") },
  };

  return {
    kv,
    requests,
    settings,
    setRoute: (r) => void (route = r),
    reset: () => {
      kv.clear();
      requests.length = 0;
    },
  };
}

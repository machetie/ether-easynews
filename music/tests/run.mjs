// Runs the whole suite and fails when no test ran at all: `node --test` with a
// glob that matches nothing exits 0, which would let a broken path pass CI.
// Usage: node tests/run.mjs [extra node --test arguments]
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const files = readdirSync(root, { recursive: true })
  .map((f) => String(f))
  .filter((f) => f.endsWith(".test.ts"))
  .sort()
  .map((f) => root + f);

if (files.length === 0) {
  console.error("no *.test.ts files found under tests/");
  process.exit(1);
}

// Node 22 before 22.18 needs the flag to run .ts files; newer versions accept it too.
const flags = process.features.typescript ? [] : ["--experimental-strip-types"];
const r = spawnSync(process.execPath, [...flags, "--test", ...process.argv.slice(2), ...files], {
  encoding: "utf8",
});
process.stdout.write(r.stdout || "");
process.stderr.write(r.stderr || "");
const ran = /^# tests (\d+)$/m.exec(r.stdout || "");
if (!ran || Number(ran[1]) === 0) {
  console.error("no tests ran");
  process.exit(1);
}
process.exit(r.status ?? 1);

// Opt-in timing for Boundary's owned-JSON walker on a large, node-dense value.
// Not a gate and not a published claim. It reproduces the retained-copy stall
// table from a host that keeps recent snapshots alive (an in-memory history),
// then prints unit costs. Usage (from the repository root):
//
//   node --import tsx scripts/perf/json-retention.ts [--module PATH] [--mode M]
//
// --mode boundary|json|weak (default: each mode in its own child process, so
// one mode's weak tables cannot slow the next), --module points at an
// alternative program entrypoint (for a before/after comparison against a saved copy).
// Knobs: SIZE_KB (500), CALLS (400), COPIES (6), RETAIN (64), UNIT_REPS (15).
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type JsonModule = {
  cloneJson<T extends Json>(value: T): T;
  canonicalJson(value: Json): string;
  hashJson(domain: string, value: Json): string;
};

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}
const modulePath = resolve(option("--module") ?? "packages/core/program/index.ts");
const mode = option("--mode");
if (mode === undefined) {
  for (const each of ["json", "weak", "boundary"]) {
    const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1]!, ...args, "--mode", each],
      { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
    if (child.status !== 0) throw new Error(`mode ${each} failed (${child.status ?? child.signal})`);
    const lines = child.stdout.trim().split("\n");
    console.log((each === "json" ? lines : lines.slice(-1)).join("\n"));
  }
  process.exit(0);
}
const number = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const SIZE_KB = number("SIZE_KB", 500), CALLS = number("CALLS", 400);
const COPIES = number("COPIES", 6), RETAIN = number("RETAIN", 64);
const UNIT_REPS = number("UNIT_REPS", 15);

const boundary = (await import(pathToFileURL(modulePath).href)) as JsonModule;

// Deterministic document: ~21k JSON nodes at 500 KB, the shape of the report.
let seed = 12345;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const WORDS = "the of and to in is you that it he was for on are as with his they at be this from have or by one had not but what all were".split(" ");
const words = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ");
const entries: Json[] = [];
for (let size = 12; size < SIZE_KB * 1024;) {
  const entry = { id: `e-${entries.length}`, title: words(5), body: words(30),
    tags: [words(1), words(1), words(1)], rev: 0, score: 1.5 };
  entries.push(entry);
  size += JSON.stringify(entry).length + 1;
}
const plain = { entries } as Json;

const ws = new WeakSet<object>(), wm = new WeakMap<object, readonly string[]>();
function weakCopy(value: any): any {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) { const r = value.map(weakCopy); Object.freeze(r); ws.add(r); return r; }
  const keys = Object.keys(value), r: any = {};
  for (const key of keys) r[key] = weakCopy(value[key]);
  Object.freeze(r); ws.add(r); wm.set(r, keys);
  return r;
}
const copiers: Record<string, (value: Json) => Json> = {
  json: (value) => Object.freeze(JSON.parse(JSON.stringify(value))),
  weak: weakCopy,
  boundary: (value) => boundary.cloneJson(value),
};

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
const round = (value: number, digits = 1) => Number(value.toFixed(digits));

function retention(mode: string) {
  const copy = copiers[mode];
  if (!copy) throw new Error(`unknown mode ${mode}`);
  let current = copy(plain);
  const times: number[] = [], retained: Json[] = [];
  for (let call = 0; call < CALLS; call++) {
    const start = performance.now();
    for (let k = 0; k < COPIES; k++) {
      current = copy(current);
      if (RETAIN && k % 2 === 0) {
        retained.push(current);
        if (retained.length > RETAIN) retained.shift();
      }
    }
    times.push(performance.now() - start);
  }
  const sorted = [...times].sort((a, b) => a - b);
  return { mode, p50: round(pct(sorted, 0.5)), p99: round(pct(sorted, 0.99)),
    max: round(sorted.at(-1)!, 0), over300: times.filter((t) => t > 300).length };
}

async function unit(name: string, run: () => unknown) {
  let best = Infinity;
  for (let rep = 0; rep < UNIT_REPS; rep++) {
    const start = performance.now();
    await run();
    best = Math.min(best, performance.now() - start);
  }
  return [name, round(best, 2)] as const;
}

const nodes = (function count(value: Json): number {
  if (value === null || typeof value !== "object") return 1;
  return 1 + (Array.isArray(value) ? value : Object.values(value)).reduce<number>((sum, child) => sum + count(child as Json), 0);
})(plain);
console.log(JSON.stringify({ module: modulePath, node: process.version, chars: JSON.stringify(plain).length,
  nodes, calls: CALLS, copies: COPIES, retain: RETAIN }));

const owned = boundary.cloneJson(plain);
const wrapper = { kind: "commit", meta: { n: 1 }, changes: { doc: owned } } as Json;
const units = Object.fromEntries([
  await unit("cloneJson(owned)", () => boundary.cloneJson(owned)),
  await unit("cloneJson(plain)", () => boundary.cloneJson(plain)),
  await unit("canonicalJson(owned)", () => boundary.canonicalJson(owned)),
  await unit("canonicalJson(plain wrapper)", () => boundary.canonicalJson(wrapper)),
  await unit("hashJson(owned)", () => boundary.hashJson("bench/v1", owned)),
  await unit("hashJson(plain wrapper)", () => boundary.hashJson("bench/v1", wrapper)),
  await unit("structuredClone", () => structuredClone(plain)),
  await unit("JSON.stringify", () => JSON.stringify(plain)),
]);
console.log(JSON.stringify({ unitMinMs: units }));
console.log(JSON.stringify(retention(mode)));

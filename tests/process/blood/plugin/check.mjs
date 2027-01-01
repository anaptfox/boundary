// The host executes only the reviewed repository fixtures after Blood
// independently reads the exact component bytes and accepts the import ABI.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import projection from "../../../conformance/v1/wasm-projection.json" with { type: "json" };
import imports from "../../../conformance/v1/wasm-import-subset.json" with { type: "json" };
import abi from "../../../conformance/v1/plugin-import-abi.json" with { type: "json" };

function run(job) {
  return execFileSync(process.argv[2], [], { input: JSON.stringify(job), encoding: "utf8", timeout: 5000 });
}
for (const v of [projection, imports, abi]) assert.equal(v.version, 1);
const schema = { type: "object", additionalProperties: false };
for (const row of projection.cases) {
  const contracts = row.interactions.map(c => ({ ...c, version: 1, inputSchema: schema, outputSchema: schema }));
  const [digest, actual] = run({ op: "wit", contracts, options: projection.options }).split("\n");
  if (row.programDigest) assert.equal(digest, row.programDigest, row.name);
  assert.deepEqual(JSON.parse(actual), row.expected, row.name);
}

// These three fixtures declare their imports in tests/fixtures/wasm-imports/wit/*/guest.wit.
// The other cases supply their reviewed qualified names directly in the shared vector.
const images = imports.interface + "#images";
const requiredByWorld = {
  compliant: [images],
  overreach: [images, imports.interface + "#publications"],
  wasi: [images, "wasi:clocks/wall-clock@0.2.0#now"],
};
for (const row of imports.cases) {
  const required = row.required ?? requiredByWorld[row.component];
  assert(required, row.name);
  assert.deepEqual(JSON.parse(run({
    op: "imports", interface: row.interface ?? imports.interface, provided: row.provided, required,
  })), row.expected, row.name);
}

// Both import-call.wat and startup-trap.wat pass these 16 UTF-8 bytes. Invoke
// the budget helper with a Blood host callback and count real callback entries.
const request = "abcdefghijklmnop";
const budget = abi.hostcallCopyBudget;
assert.equal(Buffer.byteLength(request), budget.requestBytes);
for (const { name, limit, calls, reply, replyKind, outcomes, hostCalls } of budget.cases) {
  const actual = JSON.parse(run({ op: "budget", limit, calls, reply, replyKind, request }));
  assert.deepEqual(actual, [outcomes, hostCalls, budget.default], name);
}
function fixture(path) {
  return readFileSync(new URL("../../../../" + path, import.meta.url));
}
function inspect(buffer, name = abi.interface, provided = abi.provided) {
  return JSON.parse(run({ op: "component", bytes: buffer.toString("hex"), interface: name, provided }));
}

for (const row of imports.cases) {
  const result = inspect(fixture(imports.fixtures[row.component]), row.interface ?? imports.interface, row.provided);
  // Some denied worlds contain other signatures, direct functions or nested
  // types. These are outside the synchronous host profile and fail closed.
  if (result === null) {
    assert.equal(row.expected.status, "refused", row.name);
    assert(!["compliant", "overreach"].includes(row.component), row.name);
  } else {
    assert.deepEqual(result, row.expected, row.name);
  }
}
const guest = fixture(abi.fixtures["import-call"]);
for (const bytes of [
  guest.subarray(0, 7), guest.subarray(0, -1), Buffer.alloc(8),
  Buffer.concat([guest, Buffer.from([10, 1, 1])]), // truncated import vector
  Buffer.concat([guest, Buffer.from([10, 255, 255, 255, 255, 16])]), // u32 overflow
  Buffer.from(guest.toString("hex").replace("696d61676573", "ff6d61676573"), "hex"),
]) assert.equal(inspect(bytes), null);
assert.equal(inspect(guest, abi.interface, []).status, "refused");
assert.equal(inspect(guest, abi.interface.replace("1.0.0", "2.0.0")).status, "refused");

// jco 1.44.0 (39bd7e2731e644a4906045a405f06f5320dcb84d)
// packages/jco-transpile/test/sync-fast-path/helpers.ts:148-158,220-237
// packages/jco/src/cmd/transpile.ts:211-233. Use the in-memory sync modules.
// Only the test adapter has a runtime dependency. Blood never executes JS.
const require = createRequire(new URL("../../../../packages/package.json", import.meta.url));
const { transpile } = await import(pathToFileURL(require.resolve("@bytecodealliance/jco")).href);
const bindings = new Map();
async function link(bytes) {
  const key = bytes.toString("hex");
  if (bindings.has(key)) return bindings.get(key);
  const { files, imports } = await transpile(bytes, { name: "guest", instantiation: "sync" });
  assert.deepEqual(imports, ["boundary:guest/footprints"]);
  const source = Buffer.from(files["guest.js"]).toString("base64");
  const { instantiate } = await import("data:text/javascript;base64," + source);
  const create = images => instantiate(
    file => new WebAssembly.Module(files[file]),
    { "boundary:guest/footprints": { images } },
  );
  bindings.set(key, create);
  return create;
}

async function exercise({ fixture: path, calls = 1, reply = "{}", replyKind = "ok", limit = budget.default, lifetime }) {
  const bytes = fixture(abi.fixtures[path]);
  const result = inspect(bytes);
  if (result?.status !== "satisfied") return { outcomes: ["not-started"], hostCalls: 0 };
  assert.deepEqual(result.used, ["images"]);
  const create = await link(bytes);
  let hostCalls = 0;
  const outcomes = [];
  let instance;
  let entered;
  for (let i = 0; i < calls; ++i) {
    // The fixture makes exactly one import per call (or during startup).
    // A second callback would need a persistent Blood budget for this call.
    entered = false;
    function images(input) {
      assert.equal(entered, false);
      entered = true;
      assert.equal(input, request);
      const [[outcome], count] = JSON.parse(run({ op: "budget", calls: 1, limit, reply, replyKind, request: input }));
      hostCalls += count;
      if (outcome === "unknown") throw new WebAssembly.RuntimeError("copy budget");
      if (outcome === "declared-error") throw reply;
      assert.equal(outcome, "completed");
      return reply;
    }
    try {
      if (!instance || lifetime !== "persistent") instance = create(images);
      assert.equal(instance.run(""), reply);
      outcomes.push("completed");
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) outcomes.push("unknown");
      else if (error?.payload === reply && replyKind === "err") outcomes.push("declared-error");
      else throw error;
    }
  }
  return { outcomes, hostCalls };
}
for (const row of abi.cases) {
  assert.deepEqual(await exercise(row), { outcomes: [row.certainty], hostCalls: row.hostCalls }, row.name);
}
for (const row of budget.cases) {
  assert.deepEqual(await exercise(row), { outcomes: row.outcomes, hostCalls: row.hostCalls }, row.name);
}
console.log("Blood checked", projection.cases.length, "WIT projections,", imports.cases.length,
  "component grants,", abi.cases.length, "ABI outcomes and", budget.cases.length, "runtime budgets with Jco.");

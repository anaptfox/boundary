import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { contractCompatibility } from "@foxworth/boundary/program";
import suite from "../../../conformance/v1/contract-compatibility.json" with { type: "json" };

const bytes = readFileSync(process.argv[2]);
const module = new WebAssembly.Module(bytes);
assert.deepEqual(WebAssembly.Module.imports(module), []);
const guest = new WebAssembly.Instance(module).exports;

// Blood v0.0.19 compiler/llvm/llvm_wasm_rt_tests.blood:192-209,644-650.
// Allocate inside the guest, refresh the view after growth, and free on every path.
function evaluate(data) {
  const address = guest.blood_alloc(data.length, 1);
  assert(address);
  try {
    new Uint8Array(guest.memory.buffer, address, data.length).set(data);
    return guest.boundary_compatible(address, data.length);
  } finally {
    guest.blood_free(address, data.length);
  }
}
const cases = suite.cases.map(row => {
  const expected = { ...suite.defaults, ...row.expected };
  const offered = { ...suite.defaults, ...row.offered };
  const data = Buffer.from(JSON.stringify({ expected, offered }));
  assert.equal(evaluate(data), Number(row.compatible), row.name);
  return { expected, offered, data };
});
assert.equal(evaluate(Buffer.from("{")), -1);
assert.equal(evaluate(Buffer.from([255])), -1);
console.log("Packed Blood Wasm guest passed", cases.length, "compatibility vectors, malformed JSON and invalid UTF-8 with zero imports.");
if (process.argv.includes("--bench")) {
  const rounds = 20;
  const expectedCount = suite.cases.filter(c => c.compatible).length;
  function report(label, timings) {
    assert.equal(timings.length, rounds);
    timings.sort((a, b) => a - b);
    const median = (timings[rounds / 2 - 1] + timings[rounds / 2]) / 2;
    console.log(label, rounds, "batches of", cases.length, "median ms", median.toFixed(3));
  }
  const native = execFileSync(join(dirname(process.argv[2]), "measure"), [], {
    input: JSON.stringify(cases.map(({ expected, offered }) => ({ expected, offered }))),
    encoding: "utf8", timeout: 30_000,
  });
  const nativeTimes = native.trim().split("\n").map(line => {
    const [ns, count] = line.split(" ").map(Number);
    assert.equal(count, expectedCount);
    assert.ok(ns > 0);
    return ns / 1e6;
  });
  report("Blood native, decoded values", nativeTimes.slice(1));
  for (const [label, run] of [
    ["TypeScript, objects", ({ expected, offered }) => contractCompatibility(expected, offered).compatible],
    ["Blood Wasm, JSON bytes", ({ data }) => evaluate(data)],
  ]) {
    const timings = [];
    cases.forEach(run);
    let accepted = 0;
    for (let i = 0; i < rounds; ++i) {
      const start = performance.now();
      for (const sample of cases) accepted += Number(run(sample));
      timings.push(performance.now() - start);
    }
    assert.equal(accepted, expectedCount * rounds);
    report(label, timings);
  }
}

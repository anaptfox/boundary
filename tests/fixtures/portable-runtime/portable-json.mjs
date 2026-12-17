// Exercise the installed JavaScript entry without TypeScript or source aliases.
import assert from "node:assert/strict";
import { JsonError, canonicalJson, cloneJson, hashJson, normalizeJson } from "@foxworth/boundary/program";

const original = normalizeJson({ items: [{ "2": -0, "10": "é" }] });
const copy = cloneJson(original);
assert.notEqual(copy, original);
assert.notEqual(copy.items, original.items);
assert.notEqual(copy.items[0], original.items[0]);
assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy.items) && Object.isFrozen(copy.items[0]));
assert.equal(canonicalJson(copy), '{"items":[{"10":"é","2":0}]}');
assert.equal(hashJson("test-vector/v1", { z: 1, a: "é" }),
  "sha256:f7a25a391ec012c3dd01b6deea68ee8d2ade5aae3ffe6d32da2b8febac338469");

for (const target of [{}, []]) {
  const blocked = new Proxy(target, {
    ownKeys() { throw new Error("runtime-specific failure"); },
  });
  assert.throws(() => normalizeJson({ items: [blocked] }, "request"), (error) =>
    error instanceof JsonError &&
    error.code === "JSON_INSPECTION_FAILED" &&
    error.path === "request.items[0]");
}

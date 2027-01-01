import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import plans from "../../../conformance/v1/plan.json" with { type: "json" };
import drafts from "../../../conformance/v1/draft.json" with { type: "json" };
import authority from "../../../conformance/v1/authority-diff.json" with { type: "json" };
import composition from "../../../conformance/v1/composition.json" with { type: "json" };

function run(op, value, contracts = []) {
  return execFileSync(process.argv[2], [], {
    input: JSON.stringify({ op, value, contracts }), encoding: "utf8", timeout: 5000,
  });
}

for (const v of [plans, drafts, authority, composition]) assert.equal(v.version, 1);
const schema = { type: "object", additionalProperties: false };
const contracts = plans.program.map(c => ({ version: 1, inputSchema: schema, outputSchema: schema, ...c }));
for (const row of plans.valid) {
  const [digest, reads, changes, waves] = run("plan", row.plan, contracts).split("\n");
  assert.equal(digest, row.planDigest, row.name);
  assert.deepEqual({ reads: JSON.parse(reads), changes: JSON.parse(changes) }, row.aggregateFootprints);
  assert.deepEqual(JSON.parse(waves), row.parallelWaves);
  for (const step of row.plan.steps) {
    const incomplete = contracts.filter(contract => contract.id !== step.interactionId);
    assert.equal(run("plan", row.plan, incomplete), "invalid", row.name);
  }
}
for (const row of plans.invalid) assert.equal(run("plan", row.plan, contracts), "invalid", row.name);
assert.equal(run("plan", plans.valid[0].plan, [...contracts, contracts[0]]), "invalid");
for (const { input, expected, name } of drafts.cases) {
  assert.equal(run("draft", input), expected.draftDigest, name);
  assert.equal(run("verify", { version: 1, ...input, ...expected, gap: "changed" }), "invalid", name);
}
for (const { contract, gap, proposer, createdAt, expected, name } of drafts.refusals) {
  assert.equal(run("draft", { contract, gap, proposer, createdAt }), expected.status, name);
}
for (const row of [...authority.contractCases, ...authority.projectionCases]) {
  const actual = JSON.parse(row.beforeModes
    ? run("modes", { before: row.beforeModes, after: row.afterModes })
    : run("authority", {
      before: { ...authority.defaults, ...row.before }, after: { ...authority.defaults, ...row.after },
    }));
  assert.equal(actual.verdict, row.expected.verdict, row.name);
  assert.equal(actual.callerBreaking, row.expected.callerBreaking, row.name);
  assert.deepEqual(actual.indeterminateReasons, row.expected.indeterminateReasons ?? [], row.name);
  for (const [key, value] of Object.entries(row.expected.dimensions ?? {})) {
    assert.equal(actual.dimensions[key], value, row.name + " " + key);
  }
}
const { programDigest, projectionDigest } = composition.emptySurface;
assert.equal(run("empty", null), programDigest + "/" + projectionDigest);
const [{ interactionId: id, inputSchema, directOutputSchema: outputSchema, reads, changes, title, description }] =
  composition.presentation.interactions;
const create = { id, version: 1, inputSchema, outputSchema, reads, changes };
assert.deepEqual(JSON.parse(run("present", { create: { title, description } }, [create])), composition.presentation);
assert.equal(run("present", { create: { inputSchema: {} } }, [create]), "invalid");
assert.equal(run("present", { unknown: {} }, [create]), "invalid");
console.log("Blood matched plan digests and waves, draft identities and refusals, authority changes and presentation");

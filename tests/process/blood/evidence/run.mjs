import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../control/compile.mjs";

const source = import.meta.dirname;
const dir = mkdtempSync(join(tmpdir(), "boundary-blood-evidence-"));

function vector(name) {
  const result = JSON.parse(readFileSync(join(source, "../../../conformance/v1", name + ".json"), "utf8"));
  assert.equal(result.version, 1);
  return result;
}
function native(op, value) {
  const input = JSON.stringify({ op, value });
  return JSON.parse(execFileSync(join(dir, "host"), [], { input, encoding: "utf8", timeout: 5_000 }));
}

function checkEvidence() {
  const evidence = vector("execution-evidence");
  for (const test of evidence.cases) {
    const event = structuredClone(evidence.base);
    for (const { path, value } of test.patches) {
      let parent = event;
      for (const part of path.slice(0, -1)) parent = parent[part];
      parent[path.at(-1)] = value;
    }
    assert.equal(native("evidence", event), test.valid, test.name);
    assert.equal(native("publish", event), test.valid, test.name);
  }
  const links = Array.from({ length: 129 }, (_, i) => ({ kind: "evidence", namespace: "other", id: "e" + i }));
  assert.equal(native("evidence", { ...evidence.base, parents: links }), false);

  const seam = vector("seam-fact");
  for (const test of seam.declaredEffectClassCases) assert.equal(native("class", test), test.expected);
  for (const test of seam.consequentialPredicateCases) {
    const fact = { kind: "invoked", header: { declaredEffectClass: test.declaredEffectClass }, outcome: { kind: test.outcomeKind } };
    assert.equal(native("consequential", fact), test.consequential);
  }
  assert.equal(native("observe", { kind: "seam-miss" }), null);
  for (const test of seam.observationConversion.invokedOutcomes) {
    const header = { ...evidence.base.invocation.observation, mode: test.mode };
    for (const key of seam.observationConversion.strippedFields) header[key] = "private";
    const event = native("observe", { kind: "invoked", header, outcome: { kind: test.outcomeKind }, certainty: test.certainty });
    assert.equal(event !== null, test.valid);
    if (event) assert.deepEqual(event, { ...evidence.base.invocation.observation, mode: test.mode,
      resultKind: test.outcomeKind, certainty: test.certainty });
  }
  console.log(`Blood validated ${evidence.cases.length} execution evidence cases and the seam fact vectors`);
}

function checkControl() {
  const receipts = vector("receipt-chain");
  assert.equal(native("receipt", receipts.unchainedReceipt), receipts.unchainedReceiptDigest);
  for (const test of receipts.cases) {
    const links = test.sequence.map(key => structuredClone(receipts.links[key]));
    if (test.mutate) Object.assign(links[test.mutate.index], test.mutate.patch);
    assert.equal(native("chain", { links, anchor: test.anchor }), test.valid, test.name);
  }
  assert.equal(native("chain", { links: [], anchor: null }), true);
  assert.equal(native("chain", { links: [], anchor: receipts.cases[0].anchor }), false);

  const control = vector("control-idempotency-preconditions");
  for (const test of control.idempotencyKeyValidation.cases) {
    assert.equal(native("key", test.repeat ? test.repeat.char.repeat(test.repeat.count) : test.value), test.valid, test.name);
  }
  const vectors = control.digestVectors;
  for (const test of vectors.cases) {
    const { version, id, createdAt, requestedBy, input, subject, baseline, baselineSummary, effects, state, preview, ...target }
      = vectors.baseProposalWithoutDigest;
    const result = native("proposal", { version, id, createdAt, request: { target, requestedBy, input, ...test.patch },
      plan: { subject, baseline, baselineSummary, effects, state, preview } });
    assert.equal(result.proposalDigest, test.proposalDigest, test.name);
    for (const key of vectors.publicProposalExcludedFields) assert.equal(Object.hasOwn(result, key), false);
  }
  console.log(`Blood verified ${receipts.cases.length} receipt chains, ${vectors.cases.length} proposal digests and ${control.idempotencyKeyValidation.cases.length} key cases`);
}

function checkReads() {
  const reads = vector("observed-reads");
  for (const test of [...reads.points, ...reads.queries]) {
    const { source, target, query, key, expected, name } = test;
    const result = native(query ? "query" : "point", { selector: query ?? key, source, target });
    assert.equal(result.reason, expected, name);
    assert.equal(result.reused, expected === "matching", name);
    if (query) {
      const filtered = target.filter(row => query.completed === null || row.completed === query.completed);
      if (query.order === "id-asc") filtered.sort((a, b) => a.id - b.id);
      assert.deepEqual(result.output, filtered.slice(query.offset, query.limit === null ? undefined : query.offset + query.limit), name);
    } else assert.deepEqual(result.output, Object.hasOwn(target, key) ? { kind: "present", value: target[key] } : { kind: "absent" }, name);
  }
  const debt = vector("debt-report");
  for (const test of debt.scenarios) {
    const report = native("debt", test.completeness);
    for (const key of debt.requiredTopLevelFields) assert.ok(Object.hasOwn(report, key));
    for (const key of debt.requiredGuardrailFields) assert.ok(Object.hasOwn(report.guardrails, key));
    for (const key of debt.requiredCompletenessFields) assert.ok(Object.hasOwn(report.completeness, key));
    for (const [key, value] of Object.entries(test.completeness)) assert.equal(report.completeness[key], value);
    assert.equal(report.completeness.complete, test.expectedComplete);
    const finding = report.findings.find(f => f.kind === "overbroad-projection");
    assert.equal(finding.disposition, test.expectedOverbroadDisposition);
    assert.equal(Object.hasOwn(finding, "narrowingCandidates"), test.expectedNarrowingCandidatePresent);
  }
  console.log(`Blood validated ${reads.points.length} point and ${reads.queries.length} query traces and ${debt.scenarios.length} debt scenarios`);
}

try {
  compile(dir, source, "evidence", "proof.main", "main.blood");
  checkEvidence();
  checkControl();
  checkReads();
} finally { rmSync(dir, { recursive: true, force: true }); }

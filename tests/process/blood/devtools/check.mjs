import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  admitAll, admitWhen, b, bindProjection, compileInteractions, defineInteraction, directRealizationIds,
  implementInteractions, installInteractions, pickProjection, projectAllDirect,
} from "@foxworth/boundary";
import { createProgram } from "@foxworth/boundary/program";
import {
  analyzeBoundaryDebt, createRingBufferTap, createTelemetryAggregator, isBoundaryDebtReport,
} from "@foxworth/boundary/telemetry";
import { compare, defineFixture, observe, testApp } from "@foxworth/boundary/devtools";
import { effects, infer, learning } from "../../../../packages/core/devtools/relationships";

const binary = process.argv[2];
assert.ok(binary, "Expected compiled Blood binary path as argv[2]");

function blood(op, extra = {}) {
  const raw = execFileSync(binary, [], {
    input: JSON.stringify({ op, ...extra }),
    encoding: "utf8",
    timeout: 15_000,
  });
  return JSON.parse(raw);
}

// 1. Cross-language multi-trust-tier telemetry parity (Blood vs TypeScript)
{
  const PIN_A = `sha256:${"a".repeat(64)}`;
  const PIN_B = `sha256:${"b".repeat(64)}`;
  const PIN_C = `sha256:${"c".repeat(64)}`;
  const offer = {
    version: 1,
    program: createProgram([]),
    projectionDigest: PIN_A,
    interactions: ["doc.read", "doc.write", "doc.unused"].map(id => ({
      alias: id, interactionId: id, expectedContractDigest: PIN_C, inputArity: 1, modes: ["direct"],
    })),
  };

  const agg = createTelemetryAggregator({
    caps: {
      maxTrustTiers: 8, maxInteractionsPerTier: 8, maxSchemaIssuesPerTier: 8,
      maxSeamMissesPerTier: 8, maxDenialsPerTier: 8, maxDeclaredErrorsPerTier: 8,
      maxRetryThrashPerTier: 8, maxSessionsPerTier: 2, maxOffersPerTier: 4,
    },
    retryThrashThreshold: 3,
  });
  agg.registerOffer({ manifest: offer, trustTier: "trusted" });
  agg.recordAuthorityDiff("unchanged");
  agg.recordAuthorityDiff("narrowed");
  agg.recordAuthorityDiff("widened");

  const header = (trustTier, interactionId) => ({
    bindingDigest: PIN_B, projectionDigest: PIN_A, installationId: "inst-1", installationDigest: PIN_C,
    interactionId, expectedContractDigest: PIN_C, actualContractDigest: PIN_C, mode: "direct",
    realizationId: "real-1", reads: ["doc"], changes: [], declaredEffectClass: "read-only", trustTier,
  });

  for (let i = 0; i < 2; i++) {
    agg.ingest({
      kind: "invoked", header: header("trusted", "doc.write"),
      certainty: "completed", outcome: { kind: "declared-error", code: "CONFLICT" },
    }, "s1");
  }

  const ring = createRingBufferTap({ capacity: 2, dropPolicy: "drop-newest" });
  for (let i = 0; i < 10; i++) {
    ring.tap({
      kind: "invoked", header: header("untrusted-external", `evil.${i}`),
      certainty: "unknown", outcome: { kind: "fault", cause: "realization-failed" },
    });
  }
  agg.ingestBatch(ring.drain(), (f) => `u-${f.header.interactionId.split(".")[1]}`);

  agg.ingest({
    kind: "invoked", header: header("trusted", "doc.write"),
    certainty: "completed", outcome: { kind: "declared-error", code: "CONFLICT" },
  }, "s1");
  for (let i = 0; i < 3; i++) {
    agg.ingest({
      kind: "invoked", header: header("trusted", "doc.write"), certainty: "not-started",
      outcome: { kind: "fault", cause: "invalid-input", invalidInput: { schemaPath: "$.title", rule: "minLength" } },
    }, "s2");
    agg.ingest({
      kind: "seam-miss", bindingDigest: PIN_C, projectionDigest: PIN_A, installationId: "inst-1",
      reason: "unknown-interaction", trustTier: "trusted",
    });
  }
  agg.ingest({
    kind: "invoked", header: header("trusted", "doc.read"),
    certainty: "completed", outcome: { kind: "returned" },
  }, "s2");

  const tsTrusted = analyzeBoundaryDebt(agg.snapshot());
  const tsAll = analyzeBoundaryDebt(agg.snapshot(), { includeTrustTiers: ["trusted", "untrusted-external"] });
  const bloodReports = blood("telemetry-multi");

  assert.equal(isBoundaryDebtReport(bloodReports.trusted), true, "Blood trusted report must pass TS type guard");
  assert.equal(isBoundaryDebtReport(bloodReports.all), true, "Blood all-tier report must pass TS type guard");
  assert.deepEqual(bloodReports.trusted, tsTrusted, "Blood and TS trusted multi-tier BoundaryDebtReport must match exactly");
  assert.deepEqual(bloodReports.all.completeness, tsAll.completeness, "Blood and TS all-tier completeness must match");
  assert.deepEqual(bloodReports.all.guardrails, tsAll.guardrails, "Blood and TS all-tier guardrails must match");
  assert.equal(bloodReports.trusted.completeness.complete, true);
  assert.equal(bloodReports.trusted.completeness.quarantinedDropped, 8);
  assert.equal(bloodReports.all.completeness.complete, false);
}

// 2. Cross-language observe / compare / probe parity on live HostBindings (Todo multisurface)
{
  const todoRow = b.object({ id: b.integer(), title: b.string(), completed: b.boolean() });
  const defs = {
    create: defineInteraction({
      id: "todos.create", input: b.object({ title: b.string({ minLength: 1 }) }), output: todoRow, reads: ["todos"], changes: ["todos"],
    }),
    complete: defineInteraction({
      id: "todos.complete", input: b.object({ id: b.integer({ minimum: 1 }) }), output: todoRow, reads: ["todos"], changes: ["todos"],
    }),
    list: defineInteraction({
      id: "todos.list", output: b.array(todoRow), reads: ["todos"],
    }),
  };

  function makeTsFixture(version, loseComplete) {
    return defineFixture(async ({ tap, caller }) => {
      const rows = [
        { id: 1, title: "Secret alpha", completed: false },
        { id: 2, title: "Secret beta", completed: false },
      ];
      let nextId = 3;
      const compiled = compileInteractions(defs);
      const implementations = implementInteractions(defs, {
        create({ title }) {
          const row = { id: nextId++, title, completed: false };
          rows.push(row);
          return row;
        },
        complete({ id }) {
          const row = rows.find(r => r.id === id);
          if (!row) throw new Error("not found");
          const updated = { ...row, completed: true };
          if (!loseComplete) Object.assign(row, updated);
          return updated;
        },
        list() { return rows.map(r => ({ ...r })); },
      });
      const { installation } = installInteractions(compiled, {
        installationId: `todos:${version}`,
        implementations,
        realizationIds: directRealizationIds(compiled, version),
      });
      const all = projectAllDirect(compiled);
      const screen = bindProjection(pickProjection(all, "create", "list"), installation, {
        tap, admit: admitWhen((allowed) => allowed, "denied"),
      });
      const agent = bindProjection(pickProjection(all, "complete", "list"), installation, {
        tap, admit: admitAll,
      });
      if (screen.status !== "bound" || agent.status !== "bound") throw new Error("Unbound");
      return {
        subject: { screen: screen.binding.connect(), agent: agent.binding.connect() },
        callers: { screen: caller(screen.binding, true), agent: caller(agent.binding, true) },
      };
    });
  }

  const tsTrace = await observe(makeTsFixture("v1", false), async ({ screen, agent }) => {
    await screen.direct.create({ title: "Ship Boundary" }, true);
    await screen.direct.create({ title: "Second write" }, true);
    await screen.try.create({ title: "Second write" }, false);
    await agent.direct.list(true);
    await agent.direct.complete({ id: 1 }, true);
  });
  const bloodTrace = blood("observe-todo", { capacity: 4096 });
  assert.equal(bloodTrace.complete, tsTrace.complete);
  assert.equal(bloodTrace.calls.length, tsTrace.calls.length);
  assert.deepEqual(
    bloodTrace.calls.map((c) => ({ caller: c.caller, interaction: c.interaction, outcome: c.outcome, certainty: c.certainty })),
    tsTrace.calls.map(c => ({ caller: c.caller, interaction: c.interaction, outcome: c.outcome, certainty: c.certainty })),
    "Blood and TS observed call sequences must match",
  );
  assert.deepEqual(bloodTrace.readbacks, tsTrace.readbacks, "Blood and TS readback suggestions must match exactly");
  assert.equal(JSON.stringify(bloodTrace).includes("Ship Boundary"), false);

  const bloodLagged = blood("observe-todo", { capacity: 2 });
  assert.equal(bloodLagged.complete, false);
  assert.deepEqual(bloodLagged.readbacks, []);
  assert.equal(bloodLagged.debt.completeness.dropped, 3);

  const completionRule = {
    id: "todos.complete",
    expected: { acknowledged: true, sameItem: true, visible: true },
    async run({ screen, agent }) {
      const created = await screen.direct.create({ title: "Readback probe" }, true);
      const completed = await agent.direct.complete({ id: created.id }, true);
      const rows = await screen.direct.list(true);
      const visible = rows.some((r) => r.id === created.id && r.completed === true);
      return { acknowledged: completed.completed === true, sameItem: completed.id === created.id, visible };
    },
  };
  const tsReg = await compare(makeTsFixture("v1", false), makeTsFixture("lost", true), completionRule);
  const tsPass = await compare(makeTsFixture("v1", false), makeTsFixture("fixed", false), completionRule);
  const tsBroken = await compare(makeTsFixture("bad1", true), makeTsFixture("bad2", true), completionRule);
  const bloodCmp = blood("compare-todo");

  assert.equal(bloodCmp.regression.verdict, tsReg.verdict);
  assert.deepEqual(bloodCmp.regression.after.evidence, tsReg.after.evidence);
  assert.equal(bloodCmp.pass.verdict, tsPass.verdict);
  assert.equal(bloodCmp.broken.verdict, tsBroken.verdict);

  const tsApp = testApp(makeTsFixture("v1", false), async ({ agent }) => {
    await agent.direct.complete({ id: 1 }, true);
  });
  const tsBaseProbe = await tsApp.probe();
  const tsCmpProbe = await tsApp.compare(makeTsFixture("lost", true));
  const bloodProbe = blood("probe-todo");

  assert.equal(bloodProbe.baseline.status, tsBaseProbe.status);
  assert.equal(bloodProbe.baseline.cases[0].status, tsBaseProbe.cases[0].status);
  assert.deepEqual(bloodProbe.baseline.cases[0].sample.changed, tsBaseProbe.cases[0].sample.changed);
  assert.deepEqual(
    bloodProbe.baseline.cases[0].variations.map((v) => ({ field: v.field, affected: v.affected, follows: v.follows })),
    tsBaseProbe.cases[0].variations.map((v) => ({ field: v.field, affected: v.affected, follows: v.follows })),
    "Blood and TS baseline probe variations must match",
  );
  assert.equal(bloodProbe.compare.status, tsCmpProbe.status);
  assert.equal(bloodProbe.compare.cases[0].status, tsCmpProbe.cases[0].status);
  assert.equal(bloodProbe.compare.cases[0].reason, tsCmpProbe.cases[0].reason);
  assert.deepEqual(bloodProbe.compare.issues, tsCmpProbe.issues);
  assert.equal(JSON.stringify(bloodProbe).includes("Secret alpha"), false);
  assert.ok(bloodProbe.rendered.includes("agent.complete.screen.list"));
}

// 3. Cross-language relationship inference, effects, and learning parity
{
  const first = { id: 7, completed: false }, second = { id: 42, completed: false };
  const done = { ...first, completed: true }, otherDone = { ...second, completed: true };
  const cases = [
    {
      name: "normal completion + ID variation",
      base: { before: [first, second], input: { id: 7 }, reply: done, after: [done, second] },
      variant: { before: [second, first], input: { id: 42 }, reply: otherDone, after: [otherDone, first] },
      fields: ["completed", "id"],
      field: "id",
    },
    {
      name: "lost write",
      base: { before: [first, second], input: { id: 7 }, reply: done, after: [first, second] },
      variant: { before: [second, first], input: { id: 42 }, reply: otherDone, after: [second, first] },
      fields: ["completed", "id"],
      field: "id",
    },
    {
      name: "swapped string fields",
      base: {
        before: { id: "x", title: "old", body: "old" },
        input: { id: "x", title: "Title", body: "Paragraph" },
        reply: { id: "x", title: "Paragraph", body: "Title" },
        after: { id: "x", title: "Paragraph", body: "Title" },
      },
      variant: {
        before: { id: "x", title: "old", body: "old" },
        input: { id: "x", title: "Title", body: "Changed" },
        reply: { id: "x", title: "Changed", body: "Title" },
        after: { id: "x", title: "Changed", body: "Title" },
      },
      fields: ["body", "id", "title"],
      field: "body",
    },
  ];

  for (const c of cases) {
    const actual = blood("relationships", { value: c });
    assert.deepEqual(actual.infer, infer(c.base, c.fields), `${c.name}: infer`);
    assert.deepEqual(actual.effects, effects(c.base.before, c.base.after), `${c.name}: effects`);
    assert.deepEqual(actual.learning, learning(c.base, c.variant, c.field), `${c.name}: learning`);
  }
}

console.log("Blood and TypeScript passed multi-trust-tier telemetry, observe/compare/probe, and relationship parity checks.");

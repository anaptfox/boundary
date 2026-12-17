import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  bindProjection,
  compileInteractions,
  defineInteraction,
  implementInteractions,
  installInteractions,
  projectInteractions,
  type InteractionInstallation,
} from "../../packages/core/host/index";
import {
  portableSchema,
  validateSchemaValue,
  type JsonObject,
  type JsonValue,
  type Sha256Digest,
} from "../../packages/core/program/index";
import {
  CONTROL_RECEIPT_DOMAIN,
  PUBLIC_PROPOSAL_SCHEMA,
  computeReceiptDigest,
  controlled,
  createControlCapabilities,
  createRevocationFence,
  digestControlRealization,
  proposalDigest,
  publicProposal,
  validateIdempotencyKey,
  validateRevocationKey,
  verifyProposalIntegrity,
  verifyReceiptChain,
  type ControlHook,
  type ControlHost,
  type ControlJournal,
  type ControlOptions,
  type ControlPolicy,
  type ControlTarget,
  type PreconditionCheckArgs,
  type ProposalRecord,
  type ReceiptRecord,
} from "../../packages/core/control/index";
import {
  contributeControlRequests,
  type RequestInvocationMeta,
} from "../../packages/core/control/host";
import {
  MemoryJournal,
  TestClock,
  TestIds,
  createMemoryJournal,
} from "../../packages/core/control/testing";

function loadVector<T>(name: string): T {
  const path = resolve(process.cwd(), "tests/conformance/v1", name);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

const digest = (value: string): Sha256Digest =>
  `sha256:${value.repeat(64).slice(0, 64)}`;

const baseTarget: ControlTarget = Object.freeze({
  bindingDigest: digest("d"),
  projectionDigest: digest("e"),
  installationId: "installation:docs:1",
  installationDigest: digest("f"),
  expectedProgramDigest: digest("9"),
  actualProgramDigest: digest("9"),
  programDigest: digest("a"),
  controlDigest: digest("b"),
  interactionId: "docs.publish",
  expectedContractDigest: digest("8"),
  contractDigest: digest("c"),
  requestRealizationId: "realization:docs.publish:request:1",
  executionRealizationId: "realization:docs.publish:execute:1",
  controlRealizationDigest: digest("7"),
});

function targetFor(
  interactionId: string,
  contractDigest: Sha256Digest = baseTarget.contractDigest,
  bindingSuffix = "d",
): ControlTarget {
  return Object.freeze({
    ...baseTarget,
    bindingDigest: digest(bindingSuffix),
    interactionId,
    contractDigest,
  });
}

type TestContext = {
  readonly docs: Map<string, { revision: number }>;
  worldEpoch: number;
  readonly rootId?: string;
  readonly onPreflight?: () => Promise<void> | void;
};

type Actor = { readonly id: string };

function createFixture(options?: {
  readonly journal?: ControlJournal;
  readonly clock?: TestClock;
  readonly isRevoked?: (key: string) => boolean;
  readonly policyOverrides?: Partial<ControlPolicy<Actor, TestContext>>;
  readonly checkPrecondition?: ControlHook<
    JsonObject,
    JsonObject,
    JsonObject,
    JsonObject,
    unknown,
    unknown,
    TestContext
  >["checkPrecondition"];
  readonly onPlan?: (ctx: TestContext) => number;
  readonly onApply?: () => void;
  readonly onReconcile?: () =>
    | { readonly status: "completed"; readonly value: JsonObject }
    | { readonly status: "not-applied"; readonly reason: string }
    | { readonly status: "uncertain" };
  readonly leaseDurationMs?: number;
}) {
  const clock = options?.clock ?? new TestClock(1_000);
  const journal = options?.journal ?? createMemoryJournal({ ids: new TestIds("w") });
  let planCalls = 0;
  let applyCalls = 0;
  let policyRequestChecks = 0;
  let preflightCalls = 0;
  const preflightContexts: TestContext[] = [];
  let allowRequest = true;

  const hook: ControlHook<
    JsonObject,
    JsonObject,
    JsonObject,
    JsonObject,
    unknown,
    unknown,
    TestContext
  > = {
    realizationDigest: baseTarget.controlRealizationDigest,
    state: {},
    preview: {},
    ...(options?.checkPrecondition ? { checkPrecondition: options.checkPrecondition } : {}),
    plan: ({ input, context }) => {
      planCalls += 1;
      const rev = options?.onPlan ? options.onPlan(context) : (context.docs.get(String(input["docId"] ?? "doc-1"))?.revision ?? 1);
      return {
        subject: { kind: "doc", id: String(input["docId"] ?? "doc-1") },
        baseline: { revision: rev },
        baselineSummary: `revision ${rev}`,
        effects: [{ kind: "storage", action: "publish", resource: "docs/doc-1" }],
        state: { revision: rev },
        preview: { title: "Publish", docId: input["docId"] ?? "doc-1" },
      };
    },
    apply: ({ input }) => {
      applyCalls += 1;
      options?.onApply?.();
      return { published: true, docId: input["docId"] ?? "doc-1" };
    },
    verify: ({ output }) =>
      output["published"] === true
        ? { ok: true as const }
        : { ok: false as const, message: "not published" },
    reconcile: () => options?.onReconcile?.() ?? { status: "uncertain" },
  };

  const policy: ControlPolicy<Actor, TestContext> = {
    identify: (actor) => actor.id,
    request: () => {
      policyRequestChecks += 1;
      return allowRequest ? { allow: true } : { allow: false, reason: "denied" };
    },
    approve: () => ({ allow: true }),
    grant: () => ({ allow: true }),
    execute: () => ({ allow: true }),
    reconcile: () => ({ allow: true }),
    preflight: async ({ context }) => {
      preflightCalls += 1;
      if (context !== undefined) {
        preflightContexts.push(context);
        await context.onPreflight?.();
      }
    },
    ...options?.policyOverrides,
  };

  const host: ControlHost<TestContext> = {
    inspect: () => ({
      installationId: baseTarget.installationId,
      installationDigest: baseTarget.installationDigest,
      programDigest: baseTarget.programDigest,
    }),
    resolve: (target) => ({
      target,
      hook: hook as never,
      parseInput: (value) => value,
      parseState: (value) => value,
      parsePreview: (value) => value,
      parseOutput: (value) => value,
    }),
  };

  const controlOpts: ControlOptions<Actor> = {
    journal,
    policy: policy as ControlPolicy<Actor>,
    clock,
    executor: { owner: "worker-1" },
    ...(options?.leaseDurationMs === undefined ? {} : { lease: { durationMs: options.leaseDurationMs } }),
    ...(options?.isRevoked === undefined ? {} : { isRevoked: options.isRevoked }),
  };

  const capabilities = createControlCapabilities(controlOpts, host, {
    interactionIds: ["docs.publish", "docs.archive", "ledger.debit"],
    tenant: { kind: "doc", id: "doc-1" },
  });

  return {
    clock,
    journal,
    capabilities,
    setAllowRequest: (value: boolean) => {
      allowRequest = value;
    },
    counts: () => ({ planCalls, applyCalls, policyRequestChecks, preflightCalls }),
    preflightContexts,
  };
}

describe("Conformance: control-idempotency-preconditions.json", () => {
  const vector = loadVector<{
    digestVectors: {
      baseProposalWithoutDigest: Omit<ProposalRecord, "proposalDigest">;
      publicProposalExcludedFields: string[];
      cases: Array<{
        name: string;
        patch: Record<string, unknown>;
        proposalDigest: Sha256Digest;
        matchesBaselineV1Digest: boolean;
      }>;
    };
    idempotencyKeyValidation: {
      cases: Array<{
        name: string;
        value?: string;
        repeat?: { char: string; count: number };
        valid: boolean;
        code?: string;
      }>;
    };
    idempotencyScopeCases: {
      cases: Array<{
        name: string;
        first: {
          requestedBy: string;
          interactionId: string;
          idempotencyKey: string;
          input: JsonObject;
          contractDigest: Sha256Digest;
          preconditions?: JsonValue;
          policyRequestAllows: boolean;
        };
        second: {
          requestedBy: string;
          interactionId: string;
          idempotencyKey: string;
          input: JsonObject;
          contractDigest: Sha256Digest;
          preconditions?: JsonValue;
          policyRequestAllows: boolean;
        };
        attemptLeaseActive?: boolean;
        outcome: string;
        sameProposalId?: boolean;
        code?: string;
        policyRequestChecks?: number;
        planCalls?: number;
        proposalsCreated: number;
      }>;
    };
    notAppliedFenceCases: Array<Record<string, unknown>>;
    preconditionCases: Array<Record<string, unknown>>;
    requestMetaCases: Array<Record<string, unknown>>;
  }>("control-idempotency-preconditions.json");

  it("validates all proposalDigest and PublicProposal privacy vectors", () => {
    const baseline = vector.digestVectors.cases.find((c) => c.matchesBaselineV1Digest)!;
    for (const c of vector.digestVectors.cases) {
      const candidate = {
        ...vector.digestVectors.baseProposalWithoutDigest,
        ...c.patch,
      } as Omit<ProposalRecord, "proposalDigest">;
      const computed = proposalDigest(candidate);
      expect(computed, c.name).toBe(c.proposalDigest);
      expect(computed === baseline.proposalDigest, c.name).toBe(c.matchesBaselineV1Digest);

      const full: ProposalRecord = { ...candidate, proposalDigest: computed };
      expect(verifyProposalIntegrity(full).status, c.name).toBe("valid");

      const pub = publicProposal(full) as unknown as Record<string, unknown>;
      for (const excluded of vector.digestVectors.publicProposalExcludedFields) {
        expect(Object.hasOwn(pub, excluded), `${c.name}.${excluded}`).toBe(false);
      }
      expect(validateSchemaValue(PUBLIC_PROPOSAL_SCHEMA, pub as JsonValue, c.name)).toEqual([]);
    }
  });

  it("rejects tampering on idempotencyKey, preconditions, and revocationKey", () => {
    const base = {
      ...vector.digestVectors.baseProposalWithoutDigest,
      idempotencyKey: "cmd-1",
      preconditions: { expectedRevision: 7 },
      revocationKey: "root:alpha",
    } as Omit<ProposalRecord, "proposalDigest">;
    const valid: ProposalRecord = { ...base, proposalDigest: proposalDigest(base) };
    expect(verifyProposalIntegrity(valid).status).toBe("valid");
    expect(verifyProposalIntegrity({ ...valid, idempotencyKey: "cmd-2" }).status).toBe("invalid");
    expect(verifyProposalIntegrity({ ...valid, preconditions: { expectedRevision: 8 } }).status).toBe("invalid");
    expect(verifyProposalIntegrity({ ...valid, revocationKey: "root:beta" }).status).toBe("invalid");
    expect(verifyProposalIntegrity({ ...valid, preconditions: null as never }).status).toBe("invalid");
  });

  it("validates all idempotencyKeyValidation vectors", async () => {
    const fixture = createFixture();
    const ctx: TestContext = { docs: new Map([["doc-1", { revision: 1 }]]), worldEpoch: 1 };
    for (const c of vector.idempotencyKeyValidation.cases) {
      const value = c.repeat ? c.repeat.char.repeat(c.repeat.count) : c.value!;
      if (c.valid) {
        expect(validateIdempotencyKey(value), c.name).toBe(value);
      } else {
        expect(() => validateIdempotencyKey(value), c.name).toThrowError(
          expect.objectContaining({ code: c.code }),
        );
        await expect(
          fixture.capabilities.requester.request({
            actor: { id: "actor-1" },
            context: ctx,
            target: baseTarget,
            input: { docId: "doc-1" },
            idempotencyKey: value,
          }),
          c.name,
        ).rejects.toMatchObject({ code: c.code });
      }
    }
    expect((await fixture.journal.listProposals()).length).toBe(0);
  });

  it("satisfies all idempotencyScopeCases vectors", async () => {
    for (const c of vector.idempotencyScopeCases.cases) {
      const fixture = createFixture({
        checkPrecondition: () => ({ ok: true }),
      });
      const ctx: TestContext = { docs: new Map([["doc-1", { revision: 3 }]]), worldEpoch: 1 };
      fixture.setAllowRequest(c.first.policyRequestAllows);
      const firstProposal = await fixture.capabilities.requester.request({
        actor: { id: c.first.requestedBy },
        context: ctx,
        target: targetFor(c.first.interactionId, c.first.contractDigest),
        input: c.first.input,
        idempotencyKey: c.first.idempotencyKey,
        ...(c.first.preconditions === undefined ? {} : { preconditions: c.first.preconditions }),
      });

      if (c.attemptLeaseActive) {
        await fixture.capabilities.admin.approve(firstProposal, { id: "reviewer" });
        const grant = await fixture.capabilities.admin.grant(firstProposal, { id: "issuer" });
        const stored = (await fixture.journal.getProposal(firstProposal.id))!;
        await fixture.journal.createAttempt({
          version: 1,
          id: "attempt-active-1",
          recordRevision: 1,
          proposalId: stored.id,
          proposalDigest: stored.proposalDigest,
          grantId: grant.id,
          bindingDigest: stored.bindingDigest,
          projectionDigest: stored.projectionDigest,
          installationId: stored.installationId,
          installationDigest: stored.installationDigest,
          expectedProgramDigest: stored.expectedProgramDigest,
          actualProgramDigest: stored.actualProgramDigest,
          programDigest: stored.programDigest,
          controlDigest: stored.controlDigest,
          interactionId: stored.interactionId,
          expectedContractDigest: stored.expectedContractDigest,
          contractDigest: stored.contractDigest,
          requestRealizationId: stored.requestRealizationId,
          executionRealizationId: stored.executionRealizationId,
          controlRealizationDigest: stored.controlRealizationDigest,
          execution: "started",
          verification: "pending",
          lease: { owner: "worker-1", expiresAt: 30_000, fence: 1 },
          createdAt: 1_000,
          updatedAt: 1_000,
        });
      }

      fixture.setAllowRequest(c.second.policyRequestAllows);
      const secondCall = fixture.capabilities.requester.request({
        actor: { id: c.second.requestedBy },
        context: ctx,
        target: targetFor(c.second.interactionId, c.second.contractDigest),
        input: c.second.input,
        idempotencyKey: c.second.idempotencyKey,
        ...(c.second.preconditions === undefined ? {} : { preconditions: c.second.preconditions }),
      });

      if (c.outcome === "rejected") {
        await expect(secondCall, c.name).rejects.toMatchObject({ code: c.code });
      } else {
        const secondProposal = await secondCall;
        expect(secondProposal.id === firstProposal.id, c.name).toBe(c.sameProposalId);
      }

      if (c.policyRequestChecks !== undefined) {
        expect(fixture.counts().policyRequestChecks, c.name).toBe(c.policyRequestChecks);
      }
      if (c.planCalls !== undefined) {
        expect(fixture.counts().planCalls, c.name).toBe(c.planCalls);
      }
      expect((await fixture.journal.listProposals()).length, c.name).toBe(c.proposalsCreated);
    }
  });

  it("handles concurrent idempotency races, cross-projection dedupe, and custom journal fallback", async () => {
    const fixture = createFixture();
    const ctx: TestContext = { docs: new Map([["doc-1", { revision: 3 }]]), worldEpoch: 1 };
    const [p1, p2] = await Promise.all([
      fixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: targetFor("docs.publish", baseTarget.contractDigest, "1"),
        input: { docId: "doc-1" },
        idempotencyKey: "race-1",
      }),
      fixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: targetFor("docs.publish", baseTarget.contractDigest, "2"),
        input: { docId: "doc-1" },
        idempotencyKey: "race-1",
      }),
    ]);
    expect(p1.id).toBe(p2.id);
    expect((await fixture.journal.listProposals()).length).toBe(1);

    // Custom journal without optional W5 methods still deduplicates and enforces notAppliedFence via fallback.
    const backing = new MemoryJournal(new TestIds("fallback"));
    const legacyJournal: ControlJournal = {
      nextId: (k) => backing.nextId(k),
      createProposal: (p) => backing.createProposal(p),
      getProposal: (id) => backing.getProposal(id),
      findProposalByDigest: (d) => backing.findProposalByDigest(d),
      listProposals: () => backing.listProposals(),
      createApproval: (a) => backing.createApproval(a),
      getApproval: (id) => backing.getApproval(id),
      listApprovals: (d) => backing.listApprovals(d),
      createGrant: (g) => backing.createGrant(g),
      getGrant: (id) => backing.getGrant(id),
      findGrantByProposalDigest: (d) => backing.findGrantByProposalDigest(d),
      createAttempt: (a) => backing.createAttempt(a),
      compareAndSwapAttempt: (a, rev) => backing.compareAndSwapAttempt(a, rev),
      getAttempt: (id) => backing.getAttempt(id),
      findAttemptByProposalDigest: (d) => backing.findAttemptByProposalDigest(d),
      createReceipt: (r) => backing.createReceipt(r),
      getReceipt: (id) => backing.getReceipt(id),
      findReceiptByProposalDigest: (d) => backing.findReceiptByProposalDigest(d),
    };
    const fallbackFixture = createFixture({
      journal: legacyJournal,
      leaseDurationMs: 100,
      onApply: () => {
        throw new Error("ambiguous network timeout");
      },
      onReconcile: () => ({ status: "not-applied", reason: "never committed" }),
    });
    const fp = await fallbackFixture.capabilities.requester.request({
      actor: { id: "alice" },
      context: ctx,
      target: baseTarget,
      input: { docId: "doc-1" },
      idempotencyKey: "fallback-key",
    });
    expect(
      (await fallbackFixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: baseTarget,
        input: { docId: "doc-1" },
        idempotencyKey: "fallback-key",
      })).id,
    ).toBe(fp.id);
    await fallbackFixture.capabilities.admin.approve(fp, { id: "rev" });
    const fg = await fallbackFixture.capabilities.admin.grant(fp, { id: "iss" });
    const res = await fallbackFixture.capabilities.admin.execute(fg, { id: "exec" }, ctx);
    expect(res.status).toBe("uncertain");
    if (res.status !== "uncertain") throw new Error("expected uncertain");
    fallbackFixture.clock.advance(200);
    const rec = await fallbackFixture.capabilities.admin.reconcile(res.attempt, { id: "exec" }, ctx);
    expect(rec).toEqual({ status: "not-applied", reason: "never committed" });
    await expect(
      fallbackFixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: baseTarget,
        input: { docId: "doc-1" },
        idempotencyKey: "fallback-key",
      }),
    ).rejects.toMatchObject({ code: "CONTROL_IDEMPOTENCY_FENCED" });
  });

  it("enforces notAppliedFenceCases (live lease refusal + permanent tombstone)", async () => {
    const fixture = createFixture({
      leaseDurationMs: 100,
      onApply: () => {
        throw new Error("ambiguous failure");
      },
      onReconcile: () => ({ status: "not-applied", reason: "not applied on host" }),
    });
    const ctx: TestContext = { docs: new Map([["doc-1", { revision: 1 }]]), worldEpoch: 1 };
    const tuple = {
      requestedBy: "actor-alice",
      interactionId: "ledger.debit",
      idempotencyKey: "cmd-1",
    };
    const p = await fixture.capabilities.requester.request({
      actor: { id: tuple.requestedBy },
      context: ctx,
      target: targetFor(tuple.interactionId),
      input: { accountId: "acct-1", cents: 500 },
      idempotencyKey: tuple.idempotencyKey,
    });
    await fixture.capabilities.admin.approve(p, { id: "reviewer" });
    const grant = await fixture.capabilities.admin.grant(p, { id: "issuer" });
    const execRes = await fixture.capabilities.admin.execute(grant, { id: "exec" }, ctx);
    expect(execRes.status).toBe("uncertain");
    if (execRes.status !== "uncertain") throw new Error("expected uncertain");

    // Case 1: lease active -> reconcile remains uncertain, no tombstone recorded.
    const liveReconcile = await fixture.capabilities.admin.reconcile(
      execRes.attempt,
      { id: "exec" },
      ctx,
    );
    expect(liveReconcile.status).toBe("uncertain");
    expect(await (fixture.journal as MemoryJournal).isNotAppliedFenced(tuple)).toBe(false);

    // Case 2: lease expired -> reconcile settles not-applied, permanently fences delayed replay.
    fixture.clock.advance(200);
    const settled = await fixture.capabilities.admin.reconcile(
      execRes.attempt,
      { id: "exec" },
      ctx,
    );
    expect(settled).toEqual({ status: "not-applied", reason: "not applied on host" });
    expect(await (fixture.journal as MemoryJournal).isNotAppliedFenced(tuple)).toBe(true);

    await expect(
      fixture.capabilities.requester.request({
        actor: { id: tuple.requestedBy },
        context: ctx,
        target: targetFor(tuple.interactionId),
        input: { accountId: "acct-1", cents: 500 },
        idempotencyKey: tuple.idempotencyKey,
      }),
    ).rejects.toMatchObject({ code: "CONTROL_IDEMPOTENCY_FENCED" });
    expect((await fixture.journal.listProposals()).length).toBe(1);
    expect(fixture.counts().applyCalls).toBe(1);
  });

  it("satisfies all preconditionCases vectors and forwards context to policy.preflight", async () => {
    const docRevisionCheck = ({
      preconditions,
      context,
    }: PreconditionCheckArgs<JsonObject, JsonObject, TestContext>) => {
      const pre = preconditions as { docId: string; expectedRevision: number };
      const live = context.docs.get(pre.docId);
      if (!live || live.revision !== pre.expectedRevision) {
        return { ok: false as const, reason: `expected revision ${pre.expectedRevision}` };
      }
      return { ok: true as const };
    };

    // Case 1: null preconditions rejected
    {
      const fixture = createFixture({ checkPrecondition: docRevisionCheck });
      const ctx: TestContext = { docs: new Map([["doc-1", { revision: 3 }]]), worldEpoch: 1 };
      await expect(
        fixture.capabilities.requester.request({
          actor: { id: "alice" },
          context: ctx,
          target: baseTarget,
          input: { docId: "doc-1" },
          preconditions: null,
        }),
      ).rejects.toMatchObject({ code: "CONTROL_INVALID_PRECONDITION" });
      expect((await fixture.journal.listProposals()).length).toBe(0);
    }

    // Case 2: stale-on-arrival at plan
    {
      const fixture = createFixture({ checkPrecondition: docRevisionCheck });
      const ctx: TestContext = { docs: new Map([["doc-1", { revision: 5 }]]), worldEpoch: 1 };
      await expect(
        fixture.capabilities.requester.request({
          actor: { id: "alice" },
          context: ctx,
          target: baseTarget,
          input: { docId: "doc-1" },
          preconditions: { docId: "doc-1", expectedRevision: 3 },
        }),
      ).rejects.toMatchObject({ code: "CONTROL_PRECONDITION_FAILED" });
      expect((await fixture.journal.listProposals()).length).toBe(0);
      expect(fixture.counts().planCalls).toBe(0);
    }

    // Case 3: concurrent-edit TOCTOU at execute-preflight (0 preflight debits, 0 attempts)
    {
      const fixture = createFixture({ checkPrecondition: docRevisionCheck });
      const docs = new Map([["doc-1", { revision: 3 }], ["doc-2", { revision: 1 }]]);
      const ctx: TestContext = { docs, worldEpoch: 1 };
      const p = await fixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: baseTarget,
        input: { docId: "doc-1" },
        preconditions: { docId: "doc-1", expectedRevision: 3 },
      });
      await fixture.capabilities.admin.approve(p, { id: "rev" });
      const g = await fixture.capabilities.admin.grant(p, { id: "iss" });
      docs.set("doc-1", { revision: 4 });
      await expect(
        fixture.capabilities.admin.execute(g, { id: "exec" }, ctx),
      ).rejects.toMatchObject({ code: "CONTROL_PRECONDITION_FAILED" });
      expect((await fixture.journal.listProposals()).length).toBe(1);
      expect(await fixture.journal.findAttemptByProposalDigest(p.proposalDigest)).toBeUndefined();
      expect(fixture.counts().preflightCalls).toBe(0);
      expect(fixture.counts().applyCalls).toBe(0);
    }

    // Case 4: unrelated host state advance succeeds and passes context to policy.preflight
    {
      const fixture = createFixture({ checkPrecondition: docRevisionCheck });
      const docs = new Map([["doc-1", { revision: 3 }], ["doc-2", { revision: 1 }]]);
      const ctxPlan: TestContext = { docs, worldEpoch: 100 };
      const p = await fixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctxPlan,
        target: baseTarget,
        input: { docId: "doc-1" },
        preconditions: { docId: "doc-1", expectedRevision: 3 },
      });
      await fixture.capabilities.admin.approve(p, { id: "rev" });
      const g = await fixture.capabilities.admin.grant(p, { id: "iss" });
      docs.set("doc-2", { revision: 99 });
      const ctxExec: TestContext = { docs, worldEpoch: 102 };
      const res = await fixture.capabilities.admin.execute(g, { id: "exec" }, ctxExec);
      expect(res.status).toBe("completed");
      expect(fixture.preflightContexts[0]).toBe(ctxExec);
      expect(fixture.counts().applyCalls).toBe(1);
    }

    // Case 5: legacy hook without checkPrecondition falls back to baseline equality at plan & execute
    {
      let rev = 3;
      const fixture = createFixture({ onPlan: () => rev });
      const ctx: TestContext = { docs: new Map(), worldEpoch: 1 };
      const p = await fixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: baseTarget,
        input: { docId: "doc-1" },
        preconditions: { revision: 3 },
      });
      await fixture.capabilities.admin.approve(p, { id: "rev" });
      const g = await fixture.capabilities.admin.grant(p, { id: "iss" });
      rev = 4;
      await expect(
        fixture.capabilities.admin.execute(g, { id: "exec" }, ctx),
      ).rejects.toMatchObject({ code: "CONTROL_PRECONDITION_FAILED" });
      expect(await fixture.journal.findAttemptByProposalDigest(p.proposalDigest)).toBeUndefined();
      expect(fixture.counts().applyCalls).toBe(0);
    }
  });

  it("enforces requestMeta, contract.idempotencyKey extraction, and host-derived revocationKey in contributeControlRequests", async () => {
    const schemaCompiler = {
      compileSchema(schema: unknown) {
        return { contract: schema as JsonObject };
      },
    };
    const withTraitDef = defineInteraction({
      id: "docs.publishWithTrait",
      input: portableSchema<{ readonly request?: { readonly id?: JsonValue }; readonly docId: string }>({
        type: "object",
        properties: {
          request: { type: "object" },
          docId: { type: "string" },
        },
        required: ["docId"],
      }),
      output: portableSchema<{ readonly ok: boolean }>({ type: "object" }),
      reads: ["docs"],
      changes: ["docs"],
      idempotencyKey: "request.id",
    });
    const plainDef = defineInteraction({
      id: "docs.publishPlain",
      input: portableSchema<{ readonly docId: string; readonly revocationKey?: string }>({
        type: "object",
        properties: { docId: { type: "string" }, revocationKey: { type: "string" } },
        required: ["docId"],
      }),
      output: portableSchema<{ readonly ok: boolean }>({ type: "object" }),
      reads: ["docs"],
      changes: ["docs"],
    });
    const definitions = {
      withTrait: withTraitDef,
      plain: plainDef,
    };
    const compiled = compileInteractions(definitions);
    const hook = controlled({
      realizationDigest: digest("4"),
      state: {},
      preview: {},
      plan: ({ input }) => ({
        subject: { kind: "doc", id: "doc-1" },
        baseline: { rev: 1 },
        baselineSummary: "rev 1",
        effects: [{ kind: "storage", action: "publish", resource: "docs/doc-1" }],
        state: { input: input as JsonValue },
        preview: { ok: true },
      }),
      apply: () => ({ ok: true }),
      verify: () => ({ ok: true }),
      reconcile: () => ({ status: "uncertain" as const }),
    });
    const traitControl = digestControlRealization(
      schemaCompiler,
      {
        interactionId: compiled.handles.withTrait.interactionId,
        contractDigest: compiled.handles.withTrait.contractDigest,
      },
      hook,
    );
    const plainControl = digestControlRealization(
      schemaCompiler,
      {
        interactionId: compiled.handles.plain.interactionId,
        contractDigest: compiled.handles.plain.contractDigest,
      },
      hook,
    );

    const journal = createMemoryJournal();
    const clock = new TestClock(100);
    const policy: ControlPolicy<Actor> = {
      identify: (a) => a.id,
      request: () => ({ allow: true }),
      approve: () => ({ allow: true }),
      grant: () => ({ allow: true }),
      execute: () => ({ allow: true }),
      reconcile: () => ({ allow: true }),
      preflight: () => undefined,
    };

    let currentInstallation: InteractionInstallation<TestContext> | undefined;
    const controlHost: ControlHost<TestContext> = {
      inspect: () => ({
        installationId: currentInstallation!.installationId,
        installationDigest: currentInstallation!.manifest.installationDigest,
        programDigest: currentInstallation!.manifest.program.programDigest,
      }),
      resolve: (target) => ({
        target,
        hook: (target.interactionId === "docs.publishWithTrait" ? traitControl : plainControl).hook,
        parseInput: (v) => v,
        parseState: (v) => v,
        parsePreview: (v) => v,
        parseOutput: (v) => v,
      }),
    };
    const caps = createControlCapabilities(
      { journal, policy, clock, executor: { owner: "exec-1" } },
      controlHost,
      { interactionIds: ["docs.publishWithTrait", "docs.publishPlain"], tenant: { kind: "doc", id: "doc-1" } },
    );

    let capturedRequestMetaSupport:
      | ((
          input: unknown,
          ctx: TestContext,
          reqPolicy: unknown,
          meta?: RequestInvocationMeta,
        ) => Promise<unknown>)
      | undefined;

    const requests = contributeControlRequests(compiled, caps.requester, {
      withTrait: {
        interaction: compiled.handles.withTrait,
        control: traitControl,
        executionRealizationId: "realization:trait:exec:1",
        actor: () => ({ id: "actor-1" }),
      },
      plain: {
        interaction: compiled.handles.plain,
        control: plainControl,
        executionRealizationId: "realization:plain:exec:1",
        actor: () => ({ id: "actor-1" }),
        revocationKey: (ctx) => ctx.rootId,
      },
    });
    const implementations = implementInteractions<typeof definitions, TestContext>(definitions, {
      withTrait: () => ({ ok: true }),
      plain: () => ({ ok: true }),
    });
    const installed = installInteractions<typeof definitions, TestContext>(compiled, {
      installationId: "installation:host-meta:1",
      implementations,
      requests,
      realizationIds: {
        withTrait: { direct: "realization:trait:dir:1", request: "realization:trait:req:1" },
        plain: { direct: "realization:plain:dir:1", request: "realization:plain:req:1" },
      },
    });
    currentInstallation = installed.installation;

    const projection = projectInteractions(compiled, {
      withTrait: { interaction: compiled.handles.withTrait, modes: ["request"] },
      plain: { interaction: compiled.handles.plain, modes: ["request"] },
    });
    const bound = bindProjection(projection, installed.installation, {
      admit: () => ({ decision: "allow" }),
    });
    if (bound.status !== "bound") throw new Error("expected bound");

    // Directly test request contribution 4th-arg requestMeta & contract.idempotencyKey via RequestInvocationPolicy
    const { metadataForControlRequestContributions } = await import(
      "../../packages/core/host/request-contributions"
    );
    const entries = metadataForControlRequestContributions<TestContext>(requests).entries;
    const traitEntry = entries.get("withTrait")!;
    const plainEntry = entries.get("plain")!;
    capturedRequestMetaSupport = traitEntry.request as unknown as typeof capturedRequestMetaSupport;

    const makeReqPolicy = (interactionId: string, expectedContractDigest: Sha256Digest, actualContractDigest: Sha256Digest, realizationId: string) => ({
      mode: "request" as const,
      bindingDigest: bound.binding.manifest.bindingDigest,
      projectionDigest: bound.binding.manifest.projectionDigest,
      installationId: installed.installation.installationId,
      installationDigest: installed.installation.manifest.installationDigest,
      expectedProgramDigest: bound.binding.manifest.expectedProgramDigest,
      actualProgramDigest: bound.binding.manifest.actualProgramDigest,
      installationProgramDigest: installed.installation.manifest.program.programDigest,
      interactionId,
      expectedContractDigest,
      actualContractDigest,
      realizationId,
    });

    const traitPolicy = makeReqPolicy(
      compiled.handles.withTrait.interactionId,
      compiled.handles.withTrait.contractDigest,
      compiled.handles.withTrait.contractDigest,
      "realization:trait:req:1",
    );
    const plainPolicy = makeReqPolicy(
      compiled.handles.plain.interactionId,
      compiled.handles.plain.contractDigest,
      compiled.handles.plain.contractDigest,
      "realization:plain:req:1",
    );
    const ctx: TestContext = { docs: new Map(), worldEpoch: 1, rootId: "root:host-derived" };

    // Plain without requestMeta valid
    const pPlain = (await plainEntry.request(
      { docId: "doc-1", revocationKey: "attacker-input-key" },
      ctx,
      plainPolicy,
    )) as { id: string };
    const storedPlain = (await journal.getProposal(pPlain.id))!;
    // revocationKey MUST come from host-derived callback, NEVER from input!
    expect(storedPlain.revocationKey).toBe("root:host-derived");

    // Missing contract.idempotencyKey path fails closed
    const countBefore = (await journal.listProposals()).length;
    await expect(
      traitEntry.request({ docId: "doc-1" }, ctx, traitPolicy),
    ).rejects.toMatchObject({ code: "CONTROL_INVALID_IDEMPOTENCY_KEY" });

    // Non-string contract.idempotencyKey path fails closed
    await expect(
      traitEntry.request({ request: { id: 12345 }, docId: "doc-1" }, ctx, traitPolicy),
    ).rejects.toMatchObject({ code: "CONTROL_INVALID_IDEMPOTENCY_KEY" });

    // Valid contract.idempotencyKey path extracted automatically
    const pContractKey = (await traitEntry.request(
      { request: { id: "cmd-contract-1" }, docId: "doc-1" },
      ctx,
      traitPolicy,
    )) as { id: string };
    expect((await journal.getProposal(pContractKey.id))?.idempotencyKey).toBe("cmd-contract-1");
    expect((await journal.listProposals()).length).toBe(countBefore + 1);

    // Also verify 4th-argument requestMeta handling directly on the contribution source
    // (which Phase 1A's packages/core/host/request-contributions.ts forwards).
    vi.resetModules();
    let capturedSources: Record<
      string,
      {
        request(
          input: unknown,
          context: TestContext,
          policy: unknown,
          requestMeta?: RequestInvocationMeta,
        ): Promise<unknown>;
      }
    > = {};
    vi.doMock("../../packages/core/host/request-contributions", async () => {
      const actual = await vi.importActual<typeof import("../../packages/core/host/request-contributions")>(
        "../../packages/core/host/request-contributions",
      );
      return {
        ...actual,
        createControlRequestContributions(
          c: Parameters<typeof actual.createControlRequestContributions>[0],
          sources: Parameters<typeof actual.createControlRequestContributions>[1],
        ) {
          capturedSources = sources as unknown as typeof capturedSources;
          return actual.createControlRequestContributions(c, sources);
        },
      };
    });
    const programMod = await import("../../packages/core/program/index");
    const hostIdxMod = await import("../../packages/core/host/index");
    const hostMod = await import("../../packages/core/control/host");
    const ctrlMod = await import("../../packages/core/control/index");
    const metaDefinitions = {
      withTrait: hostIdxMod.defineInteraction({
        id: "docs.publishWithTrait",
        input: programMod.portableSchema<{ readonly request?: { readonly id?: JsonValue }; readonly docId: string }>({
          type: "object",
          properties: { request: { type: "object" }, docId: { type: "string" } },
          required: ["docId"],
        }),
        output: programMod.portableSchema<{ readonly ok: boolean }>({ type: "object" }),
        reads: ["docs"],
        changes: ["docs"],
        idempotencyKey: "request.id",
      }),
      plain: hostIdxMod.defineInteraction({
        id: "docs.publishPlain",
        input: programMod.portableSchema<{ readonly docId: string; readonly revocationKey?: string }>({
          type: "object",
          properties: { docId: { type: "string" }, revocationKey: { type: "string" } },
          required: ["docId"],
        }),
        output: programMod.portableSchema<{ readonly ok: boolean }>({ type: "object" }),
        reads: ["docs"],
        changes: ["docs"],
      }),
    };
    const metaCompiled = hostIdxMod.compileInteractions(metaDefinitions);
    const metaTraitControl = ctrlMod.digestControlRealization(
      schemaCompiler,
      {
        interactionId: metaCompiled.handles.withTrait.interactionId,
        contractDigest: metaCompiled.handles.withTrait.contractDigest,
      },
      ctrlMod.controlled(hook),
    );
    const metaPlainControl = ctrlMod.digestControlRealization(
      schemaCompiler,
      {
        interactionId: metaCompiled.handles.plain.interactionId,
        contractDigest: metaCompiled.handles.plain.contractDigest,
      },
      ctrlMod.controlled(hook),
    );
    const metaJournal = createMemoryJournal();
    const metaHost: ControlHost<TestContext> = {
      inspect: () => ({
        installationId: installed.installation.installationId,
        installationDigest: installed.installation.manifest.installationDigest,
        programDigest: metaCompiled.program.programDigest,
      }),
      resolve: (target) => ({
        target,
        hook: (target.interactionId === "docs.publishWithTrait"
          ? metaTraitControl
          : metaPlainControl
        ).hook,
        parseInput: (v) => v,
        parseState: (v) => v,
        parsePreview: (v) => v,
        parseOutput: (v) => v,
      }),
    };
    const metaCaps = ctrlMod.createControlCapabilities(
      { journal: metaJournal, policy, clock, executor: { owner: "exec-1" } },
      metaHost,
      { interactionIds: ["docs.publishWithTrait", "docs.publishPlain"], tenant: { kind: "doc", id: "doc-1" } },
    );
    hostMod.contributeControlRequests(metaCompiled, metaCaps.requester, {
      withTrait: {
        interaction: metaCompiled.handles.withTrait,
        control: metaTraitControl,
        executionRealizationId: "realization:trait:exec:1",
        actor: () => ({ id: "actor-1" }),
      },
      plain: {
        interaction: metaCompiled.handles.plain,
        control: metaPlainControl,
        executionRealizationId: "realization:plain:exec:1",
        actor: () => ({ id: "actor-1" }),
        revocationKey: (context) => context.rootId,
      },
    });
    vi.doUnmock("../../packages/core/host/request-contributions");

    const metaTraitPolicy = makeReqPolicy(
      metaCompiled.handles.withTrait.interactionId,
      metaCompiled.handles.withTrait.contractDigest,
      metaCompiled.handles.withTrait.contractDigest,
      "realization:trait:req:1",
    );
    const metaPlainPolicy = makeReqPolicy(
      metaCompiled.handles.plain.interactionId,
      metaCompiled.handles.plain.contractDigest,
      metaCompiled.handles.plain.contractDigest,
      "realization:plain:req:1",
    );
    const metaTraitPolicyFixed = {
      ...metaTraitPolicy,
      installationProgramDigest: metaCompiled.program.programDigest,
    };
    const metaPlainPolicyFixed = {
      ...metaPlainPolicy,
      installationProgramDigest: metaCompiled.program.programDigest,
    };

    // Attempting to pass revocationKey via requestMeta fails closed
    await expect(
      (capturedSources["plain"]!.request as (...a: unknown[]) => Promise<unknown>)(
        { docId: "doc-1" },
        ctx,
        metaPlainPolicyFixed,
        { idempotencyKey: "k1", revocationKey: "attacker-meta-key" },
      ),
    ).rejects.toMatchObject({ code: "CONTROL_INVALID_RECORD" });

    // Plain with valid requestMeta (idempotencyKey + preconditions)
    const pMeta = (await capturedSources["plain"]!.request(
      { docId: "doc-1" },
      ctx,
      metaPlainPolicyFixed,
      { idempotencyKey: "cmd-1", preconditions: { rev: 1 } },
    )) as { id: string };
    expect((await metaJournal.getProposal(pMeta.id))?.idempotencyKey).toBe("cmd-1");
    expect((await metaJournal.getProposal(pMeta.id))?.preconditions).toEqual({ rev: 1 });

    // Agreement between requestMeta.idempotencyKey and contract.idempotencyKey ("request.id")
    const pAgree = (await capturedSources["withTrait"]!.request(
      { request: { id: "cmd-match-1" }, docId: "doc-1" },
      ctx,
      metaTraitPolicyFixed,
      { idempotencyKey: "cmd-match-1" },
    )) as { id: string };
    expect((await metaJournal.getProposal(pAgree.id))?.idempotencyKey).toBe("cmd-match-1");

    // Disagreement fails closed with CONTROL_INVALID_IDEMPOTENCY_KEY
    const metaCountBefore = (await metaJournal.listProposals()).length;
    await expect(
      capturedSources["withTrait"]!.request(
        { request: { id: "cmd-from-input" }, docId: "doc-1" },
        ctx,
        metaTraitPolicyFixed,
        { idempotencyKey: "cmd-from-meta" },
      ),
    ).rejects.toMatchObject({ code: "CONTROL_INVALID_IDEMPOTENCY_KEY" });
    expect((await metaJournal.listProposals()).length).toBe(metaCountBefore);
  });
});

describe("Conformance: revocation-fence.json", () => {
  const vector = loadVector<{
    digestVectors: {
      baseProposalWithoutDigest: Omit<ProposalRecord, "proposalDigest">;
      publicProposalExcludedFields: string[];
      cases: Array<{
        name: string;
        patch: Record<string, unknown>;
        proposalDigest: Sha256Digest;
        matchesBaselineV1Digest: boolean;
      }>;
    };
    revocationKeyValidation: {
      cases: Array<{
        name: string;
        value?: string;
        repeat?: { char: string; count: number };
        valid: boolean;
        code?: string;
      }>;
    };
  }>("revocation-fence.json");

  it("validates revocationKey proposalDigest and validation vectors", async () => {
    const baseline = vector.digestVectors.cases.find((c) => c.matchesBaselineV1Digest)!;
    for (const c of vector.digestVectors.cases) {
      const candidate = {
        ...vector.digestVectors.baseProposalWithoutDigest,
        ...c.patch,
      } as Omit<ProposalRecord, "proposalDigest">;
      const computed = proposalDigest(candidate);
      expect(computed, c.name).toBe(c.proposalDigest);
      expect(computed === baseline.proposalDigest, c.name).toBe(c.matchesBaselineV1Digest);
      const pub = publicProposal({ ...candidate, proposalDigest: computed }) as unknown as Record<string, unknown>;
      for (const excluded of vector.digestVectors.publicProposalExcludedFields) {
        expect(Object.hasOwn(pub, excluded), `${c.name}.${excluded}`).toBe(false);
      }
    }

    const fixture = createFixture();
    const ctx: TestContext = { docs: new Map(), worldEpoch: 1 };
    for (const c of vector.revocationKeyValidation.cases) {
      const value = c.repeat ? c.repeat.char.repeat(c.repeat.count) : c.value!;
      if (c.valid) {
        expect(validateRevocationKey(value), c.name).toBe(value);
      } else {
        expect(() => validateRevocationKey(value), c.name).toThrowError(
          expect.objectContaining({ code: c.code }),
        );
        await expect(
          fixture.capabilities.requester.request({
            actor: { id: "alice" },
            context: ctx,
            target: baseTarget,
            input: { docId: "doc-1" },
            revocationKey: value,
          }),
          c.name,
        ).rejects.toMatchObject({ code: c.code });
      }
    }
  });

  it("enforces createRevocationFence, FenceBound residual inventory, sibling isolation, and reconcile/replay bypass", async () => {
    const journal = createMemoryJournal({ ids: new TestIds("fence") });
    const fence = createRevocationFence({ journal, requireActiveRoot: true });
    expect(fence.registerRoot("root-A")).toBe(true);
    expect(fence.registerRoot("root-X")).toBe(true);
    expect(fence.hasActiveRoot("root-A")).toBe(true);
    expect(fence.isRevoked("root-A")).toBe(false);
    // Unrecognized key fails closed when active roots are registered.
    expect(fence.isRevoked("root-unregistered")).toBe(true);

    let failApply = false;
    let reconcileMode: "completed" | "not-applied" = "completed";
    const fixture = createFixture({
      journal,
      leaseDurationMs: 100,
      isRevoked: fence.isRevoked,
      onApply: () => {
        if (failApply) throw new Error("crash after apply");
      },
      onReconcile: () =>
        reconcileMode === "completed"
          ? { status: "completed", value: { published: true } }
          : { status: "not-applied", reason: "never applied" },
    });
    const ctx: TestContext = { docs: new Map(), worldEpoch: 1 };

    // 1. Pre-fence in-flight uncertain attempt under root-A
    failApply = true;
    const pInFlight = await fixture.capabilities.requester.request({
      actor: { id: "alice" },
      context: ctx,
      target: baseTarget,
      input: { docId: "doc-1" },
      revocationKey: "root-A",
      idempotencyKey: "in-flight-1",
    });
    await fixture.capabilities.admin.approve(pInFlight, { id: "rev" });
    const gInFlight = await fixture.capabilities.admin.grant(pInFlight, { id: "iss" });
    const resUncertain = await fixture.capabilities.admin.execute(gInFlight, { id: "exec" }, ctx);
    expect(resUncertain.status).toBe("uncertain");
    if (resUncertain.status !== "uncertain") throw new Error("expected uncertain");

    // 2. Unstarted approved/granted proposal under root-A, plus unapproved proposal under root-A
    const pGranted = await fixture.capabilities.requester.request({
      actor: { id: "alice" },
      context: ctx,
      target: baseTarget,
      input: { docId: "doc-2" },
      revocationKey: "root-A",
    });
    await fixture.capabilities.admin.approve(pGranted, { id: "rev" });
    const gGranted = await fixture.capabilities.admin.grant(pGranted, { id: "iss" });

    const pPending = await fixture.capabilities.requester.request({
      actor: { id: "alice" },
      context: ctx,
      target: baseTarget,
      input: { docId: "doc-3" },
      revocationKey: "root-A",
    });
    const pForGrant = await fixture.capabilities.requester.request({
      actor: { id: "alice" },
      context: ctx,
      target: baseTarget,
      input: { docId: "doc-4" },
      revocationKey: "root-A",
    });
    await fixture.capabilities.admin.approve(pForGrant, { id: "rev" });

    // 3. Completed proposal under root-A (should still replay post-revoke!)
    failApply = false;
    const pCompleted = await fixture.capabilities.requester.request({
      actor: { id: "alice" },
      context: ctx,
      target: baseTarget,
      input: { docId: "doc-5" },
      revocationKey: "root-A",
    });
    await fixture.capabilities.admin.approve(pCompleted, { id: "rev" });
    const gCompleted = await fixture.capabilities.admin.grant(pCompleted, { id: "iss" });
    const resCompleted = await fixture.capabilities.admin.execute(gCompleted, { id: "exec" }, ctx);
    expect(resCompleted.status).toBe("completed");

    // 4. Sibling root-X proposal
    const pSibling = await fixture.capabilities.requester.request({
      actor: { id: "alice" },
      context: ctx,
      target: baseTarget,
      input: { docId: "doc-sibling" },
      revocationKey: "root-X",
    });
    await fixture.capabilities.admin.approve(pSibling, { id: "rev" });
    const gSibling = await fixture.capabilities.admin.grant(pSibling, { id: "iss" });

    // Revoke root-A! FenceBound returns ONLY the in-flight attempt (not completed!).
    const revoked = await fence.revoke("root-A");
    expect(revoked).toEqual({
      revoked: true,
      upperBoundAttemptIds: [resUncertain.attempt.id],
    });
    expect(fence.hasActiveRoot("root-A")).toBe(false);
    expect(fence.isRevoked("root-A")).toBe(true);
    // Monotone: cannot re-register revoked root
    expect(fence.registerRoot("root-A")).toBe(false);
    expect(fence.isRevoked("root-A")).toBe(true);

    // Request, approve, grant, pre-attempt execute all fail closed with CONTROL_REVOKED
    await expect(
      fixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: baseTarget,
        input: { docId: "doc-new" },
        revocationKey: "root-A",
      }),
    ).rejects.toMatchObject({ code: "CONTROL_REVOKED" });
    await expect(
      fixture.capabilities.admin.approve(pPending, { id: "rev" }),
    ).rejects.toMatchObject({ code: "CONTROL_REVOKED" });
    await expect(
      fixture.capabilities.admin.grant(pForGrant, { id: "iss" }),
    ).rejects.toMatchObject({ code: "CONTROL_REVOKED" });
    const applyBefore = fixture.counts().applyCalls;
    await expect(
      fixture.capabilities.admin.execute(gGranted, { id: "exec" }, ctx),
    ).rejects.toMatchObject({ code: "CONTROL_REVOKED" });
    expect(await journal.findAttemptByProposalDigest(pGranted.proposalDigest)).toBeUndefined();
    expect(fixture.counts().applyCalls).toBe(applyBefore);

    // Sibling root-X remains 100% live!
    expect((await fixture.capabilities.admin.execute(gSibling, { id: "exec" }, ctx)).status).toBe("completed");

    // Existing-attempt replay bypasses isRevoked (for both completed and uncertain)
    expect(await fixture.capabilities.admin.execute(gCompleted, { id: "exec" }, ctx)).toEqual(resCompleted);
    expect(await fixture.capabilities.admin.execute(gInFlight, { id: "exec" }, ctx)).toEqual(resUncertain);

    // Reconcile explicitly bypasses isRevoked!
    fixture.clock.advance(200);
    reconcileMode = "completed";
    const reconciled = await fixture.capabilities.admin.reconcile(
      resUncertain.attempt,
      { id: "exec" },
      ctx,
    );
    expect(reconciled.status).toBe("completed");
  });

  it("enforces asyncSuspensionToctouCases and throwing isRevoked predicate", async () => {
    // 1. Revoke during async preflight -> fails closed before createAttempt
    {
      const fence = createRevocationFence();
      const fixture = createFixture({ isRevoked: fence.isRevoked });
      const ctx: TestContext = {
        docs: new Map(),
        worldEpoch: 1,
        onPreflight: async () => {
          await fence.revoke("root-A");
        },
      };
      const p = await fixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: baseTarget,
        input: { docId: "doc-1" },
        revocationKey: "root-A",
      });
      await fixture.capabilities.admin.approve(p, { id: "rev" });
      const g = await fixture.capabilities.admin.grant(p, { id: "iss" });
      await expect(
        fixture.capabilities.admin.execute(g, { id: "exec" }, ctx),
      ).rejects.toMatchObject({ code: "CONTROL_REVOKED" });
      expect(await fixture.journal.findAttemptByProposalDigest(p.proposalDigest)).toBeUndefined();
      expect(fixture.counts().applyCalls).toBe(0);
    }

    // 2. Revoke between createAttempt and apply -> settles attempt to not-applied + fences idempotencyKey
    {
      const backing = createMemoryJournal({ ids: new TestIds("race") });
      const fence = createRevocationFence({ journal: backing });
      const raceJournal: ControlJournal = {
        nextId: (k) => backing.nextId(k),
        createProposal: (p) => backing.createProposal(p),
        getProposal: (id) => backing.getProposal(id),
        findProposalByDigest: (d) => backing.findProposalByDigest(d),
        findProposalByIdempotencyKey: (s) => backing.findProposalByIdempotencyKey(s),
        recordNotAppliedFence: (s) => backing.recordNotAppliedFence(s),
        isNotAppliedFenced: (s) => backing.isNotAppliedFenced(s),
        listProposals: () => backing.listProposals(),
        createApproval: (a) => backing.createApproval(a),
        getApproval: (id) => backing.getApproval(id),
        listApprovals: (d) => backing.listApprovals(d),
        createGrant: (g) => backing.createGrant(g),
        getGrant: (id) => backing.getGrant(id),
        findGrantByProposalDigest: (d) => backing.findGrantByProposalDigest(d),
        async createAttempt(attempt) {
          const created = await backing.createAttempt(attempt);
          await fence.revoke("root-A");
          return created;
        },
        compareAndSwapAttempt: (a, rev) => backing.compareAndSwapAttempt(a, rev),
        getAttempt: (id) => backing.getAttempt(id),
        findAttemptByProposalDigest: (d) => backing.findAttemptByProposalDigest(d),
        createReceipt: (r) => backing.createReceipt(r),
        getReceipt: (id) => backing.getReceipt(id),
        findReceiptByProposalDigest: (d) => backing.findReceiptByProposalDigest(d),
      };
      const fixture = createFixture({ journal: raceJournal, isRevoked: fence.isRevoked });
      const ctx: TestContext = { docs: new Map(), worldEpoch: 1 };
      const p = await fixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: baseTarget,
        input: { docId: "doc-1" },
        revocationKey: "root-A",
        idempotencyKey: "race-between-attempt-and-apply",
      });
      await fixture.capabilities.admin.approve(p, { id: "rev" });
      const g = await fixture.capabilities.admin.grant(p, { id: "iss" });
      const res = await fixture.capabilities.admin.execute(g, { id: "exec" }, ctx);
      expect(res).toEqual({ status: "not-applied", reason: "revoked before apply" });
      expect(fixture.counts().applyCalls).toBe(0);
      expect((await backing.findAttemptByProposalDigest(p.proposalDigest))?.execution).toBe("not-applied");
      await expect(
        fixture.capabilities.requester.request({
          actor: { id: "alice" },
          context: ctx,
          target: baseTarget,
          input: { docId: "doc-1" },
          revocationKey: "root-A",
          idempotencyKey: "race-between-attempt-and-apply",
        }),
      ).rejects.toMatchObject({ code: "CONTROL_IDEMPOTENCY_FENCED" });
    }

    // 3. Throwing isRevoked predicate fails closed as CONTROL_REVOKED
    {
      const fixture = createFixture({
        isRevoked: () => {
          throw new Error("arbiter unreachable");
        },
      });
      const ctx: TestContext = { docs: new Map(), worldEpoch: 1 };
      await expect(
        fixture.capabilities.requester.request({
          actor: { id: "alice" },
          context: ctx,
          target: baseTarget,
          input: { docId: "doc-1" },
          revocationKey: "root-A",
        }),
      ).rejects.toMatchObject({ code: "CONTROL_REVOKED" });
      expect(fixture.counts().applyCalls).toBe(0);
    }
  });
});

describe("Conformance: receipt-chain.json", () => {
  const vector = loadVector<{
    domain: string;
    unchainedReceiptDigest: Sha256Digest;
    unchainedReceipt: ReceiptRecord;
    links: Record<string, ReceiptRecord>;
    cases: Array<{
      name: string;
      sequence: string[];
      mutate?: { index: number; patch: Record<string, unknown> };
      anchor: { expectedHeadDigest: Sha256Digest; expectedHeadSequence: number } | null;
      valid: boolean;
    }>;
  }>("receipt-chain.json");

  it("matches unchainedReceiptDigest and all verifyReceiptChain tamper vectors", () => {
    expect(CONTROL_RECEIPT_DOMAIN).toBe(vector.domain);
    expect(computeReceiptDigest(vector.unchainedReceipt)).toBe(vector.unchainedReceiptDigest);

    for (const c of vector.cases) {
      const chain = c.sequence.map((key) => ({ ...vector.links[key]! }));
      if (c.mutate) {
        chain[c.mutate.index] = {
          ...chain[c.mutate.index]!,
          ...c.mutate.patch,
        } as ReceiptRecord;
      }
      const result = verifyReceiptChain(chain, c.anchor);
      expect(result.ok, c.name).toBe(c.valid);
    }
    expect(verifyReceiptChain([]).ok).toBe(true);
    expect(
      verifyReceiptChain([], {
        expectedHeadDigest: vector.links["r1"]!.receiptDigest!,
        expectedHeadSequence: 1,
      }).ok,
    ).toBe(false);
  });

  it("omits chain fields when disabled and atomically chains terminal receipts when enabled", async () => {
    const unchainedFixture = createFixture({ journal: createMemoryJournal() });
    const ctx: TestContext = { docs: new Map(), worldEpoch: 1 };
    const p0 = await unchainedFixture.capabilities.requester.request({
      actor: { id: "alice" },
      context: ctx,
      target: baseTarget,
      input: { docId: "doc-0" },
    });
    await unchainedFixture.capabilities.admin.approve(p0, { id: "rev" });
    const g0 = await unchainedFixture.capabilities.admin.grant(p0, { id: "iss" });
    const r0 = await unchainedFixture.capabilities.admin.execute(g0, { id: "exec" }, ctx);
    expect(r0.status).toBe("completed");
    if (r0.status !== "completed") throw new Error("expected completed");
    expect(r0.receipt.sequence).toBeUndefined();
    expect(r0.receipt.prevReceiptDigest).toBeUndefined();
    expect(r0.receipt.receiptDigest).toBeUndefined();

    const chainedJournal = createMemoryJournal({ chainReceipts: true });
    const chainedFixture = createFixture({ journal: chainedJournal });
    const grants = [];
    for (let i = 1; i <= 3; i += 1) {
      const p = await chainedFixture.capabilities.requester.request({
        actor: { id: "alice" },
        context: ctx,
        target: baseTarget,
        input: { docId: `doc-${i}` },
      });
      await chainedFixture.capabilities.admin.approve(p, { id: "rev" });
      grants.push(await chainedFixture.capabilities.admin.grant(p, { id: "iss" }));
    }
    const results = await Promise.all(
      grants.map((g) => chainedFixture.capabilities.admin.execute(g, { id: "exec" }, ctx)),
    );
    for (const res of results) expect(res.status).toBe("completed");
    const receipts = await chainedJournal.listReceipts();
    expect(receipts.length).toBe(3);
    expect(receipts[0]!.sequence).toBe(1);
    expect(receipts[0]!.prevReceiptDigest).toBeUndefined();
    expect(receipts[1]!.sequence).toBe(2);
    expect(receipts[1]!.prevReceiptDigest).toBe(receipts[0]!.receiptDigest);
    expect(receipts[2]!.sequence).toBe(3);
    expect(receipts[2]!.prevReceiptDigest).toBe(receipts[1]!.receiptDigest);

    const verified = verifyReceiptChain(receipts, {
      expectedHeadDigest: receipts[2]!.receiptDigest!,
      expectedHeadSequence: 3,
    });
    expect(verified).toEqual({
      ok: true,
      length: 3,
      headSequence: 3,
      headDigest: receipts[2]!.receiptDigest,
    });

    // Replay returns identical chained receipt and appends no duplicate link.
    const replay = await chainedFixture.capabilities.admin.execute(grants[0]!, { id: "exec" }, ctx);
    expect(replay).toEqual(results[0]);
    expect((await chainedJournal.listReceipts()).length).toBe(3);
  });
});

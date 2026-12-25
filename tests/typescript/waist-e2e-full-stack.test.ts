import { describe, expect, it } from "vitest";
import {
  compileInteractions,
  createModuleHost,
  defineInteraction,
  defineModule,
  type SeamFact,
} from "../../packages/core/host/index";
import { portableSchema } from "../../packages/core/program/index";
import {
  controlled,
  createControlCapabilities,
  createRevocationFence,
  digestControlRealization,
  verifyReceiptChain,
  type ControlHost,
} from "../../packages/core/control/index";
import { contributeControlRequests } from "../../packages/core/control/host";
import {
  createMemoryJournal,
  TestClock,
  TestIds,
} from "../../packages/core/control/testing";
import {
  RemoteProtocolRejection,
} from "../../packages/core/handoff/index";
import {
  createInvocationState,
  createProjectionClient,
  createRemoteSession,
} from "../../packages/callers/client/index";
import { describeInteractionError } from "../../packages/callers/react/use-interaction";
import {
  createBoundaryWaistTransport,
  exposeBoundaryOnWaist,
  type WaistPacket,
} from "../../packages/adapters/waist/index";
import {
  createFootprintTracker,
  verifyFootprint,
} from "../../packages/core/testing/index";
import {
  analyzeBoundaryDebt,
  createRingBufferTap,
  createTelemetryAggregator,
} from "@foxworth/boundary/telemetry";

const readDoc = defineInteraction({
  id: "docs.read",
  input: portableSchema({
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  }),
  output: portableSchema({
    type: "object",
    properties: { rev: { type: "integer" }, text: { type: "string" } },
    required: ["rev", "text"],
    additionalProperties: false,
  }),
  reads: ["docs:doc:{input.id}"],
  changes: [],
});

const editDoc = defineInteraction({
  id: "docs.edit",
  input: portableSchema({
    type: "object",
    properties: { id: { type: "string" }, text: { type: "string" } },
    required: ["id", "text"],
    additionalProperties: false,
  }),
  output: portableSchema({
    type: "object",
    properties: { rev: { type: "integer" } },
    required: ["rev"],
    additionalProperties: false,
  }),
  reads: ["docs:doc:{input.id}"],
  changes: ["docs:doc:{input.id}"],
});

const purgeDoc = defineInteraction({
  id: "docs.purge",
  input: portableSchema({ type: "object", properties: {}, additionalProperties: false }),
  output: portableSchema({
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  }),
  reads: [],
  changes: ["docs:all"],
});

describe("End-to-end full stack: ModuleHost -> Waist -> RemoteSession -> Control W4/W5/W6 -> Telemetry", () => {
  it("exercises ModuleHost tap/isRevoked, Waist transport, Control W4/W5/W6 + receipt chain, and Telemetry E2E", async () => {
    const docs = new Map<string, { rev: number; text: string }>([
      ["d1", { rev: 1, text: "initial" }],
    ]);

    type Ctx = { readonly actorId: string; readonly rootId?: string };
    type Actor = { readonly id: string };

    const journal = createMemoryJournal({
      ids: new TestIds("e2e"),
      chainReceipts: true,
    });
    const clock = new TestClock(10_000);
    const fence = createRevocationFence({ journal, requireActiveRoot: true });
    fence.registerRoot("root-alpha");

    const stateSchema = portableSchema({
      type: "object",
      properties: { id: { type: "string" }, rev: { type: "integer" } },
      required: ["id", "rev"],
      additionalProperties: false,
    });
    const previewSchema = portableSchema({
      type: "object",
      properties: { rev: { type: "integer" } },
      required: ["rev"],
      additionalProperties: false,
    });

    const editHook = controlled<
      { id: string; text: string },
      { rev: number },
      { id: string; rev: number },
      { rev: number },
      typeof stateSchema,
      typeof previewSchema,
      Ctx
    >({
      realizationDigest: `sha256:${"a".repeat(64)}`,
      state: stateSchema,
      preview: previewSchema,
      plan: ({ input }) => {
        const cur = docs.get(input.id) ?? { rev: 0, text: "" };
        return {
          summary: `edit ${input.id}`,
          state: { id: input.id, rev: cur.rev },
          preview: { rev: cur.rev },
          baseline: { rev: cur.rev },
          baselineSummary: `rev ${cur.rev}`,
          effects: [{ kind: "write", action: "edit", resource: `docs:doc:${input.id}` }],
          subject: { kind: "doc", id: input.id },
          tenant: { kind: "doc", id: "workspace" },
        };
      },
      checkPrecondition: ({ input, preconditions }) => {
        const expected = (preconditions as { expectedRev?: number } | undefined)?.expectedRev;
        const cur = docs.get(input.id)?.rev ?? 0;
        if (expected !== undefined && expected !== cur) {
          return { ok: false, reason: `stale rev ${expected} != ${cur}` };
        }
        return { ok: true };
      },
      apply: async ({ input }) => {
        const cur = docs.get(input.id) ?? { rev: 0, text: "" };
        const next = { rev: cur.rev + 1, text: input.text };
        docs.set(input.id, next);
        return { rev: next.rev };
      },
      verify: async () => ({ ok: true as const }),
      reconcile: async () => ({ status: "not-applied", reason: "never started" }),
    });

    const docsModule = defineModule({ readDoc, editDoc, purgeDoc });

    const ring = createRingBufferTap({ capacity: 128 });
    const rawFacts: SeamFact[] = [];
    let controlCaps!: ReturnType<typeof createControlCapabilities<Actor, Ctx>>;

    const host = createModuleHost({
      installationId: "inst-e2e-1",
      realizationVersion: "1",
      trustTier: "waist-peer",
      tap: (fact) => {
        rawFacts.push(fact);
        ring.tap(fact);
      },
      isRevoked: (ctx) => fence.isRevoked(ctx.rootId),
      modules: {
        docs: docsModule.install<Ctx>({
          handlers: {
            readDoc: async (input) => {
              const { id } = input as { id: string };
              return docs.get(id) ?? { rev: 0, text: "" };
            },
            purgeDoc: async () => ({ ok: true }),
          },
        }),
      },
      contributeRequests: ({ compiled, handles, getInstallation }) => {
        const editDescriptor = compiled.program.interactions.find(
          (entry) => entry.contract.id === "docs.edit",
        )!;
        const resolvedControl = digestControlRealization<Ctx>(
          {
            compileSchema: (schema: unknown) => ({
              contract: (schema as { schema?: unknown }).schema ?? schema,
              parse: (value: unknown) => value,
            }),
          } as never,
          {
            interactionId: "docs.edit",
            contractDigest: editDescriptor.contractDigest,
          },
          editHook,
        );
        const controlHost: ControlHost<Ctx> = {
          inspect: () => {
            const inst = getInstallation();
            return {
              installationId: inst.installationId,
              installationDigest: inst.manifest.installationDigest,
              programDigest: compiled.program.programDigest,
            };
          },
          resolve: (target) => ({
            target,
            hook: editHook as never,
            parseInput: (v) => v as never,
            parseState: (v) => v as never,
            parsePreview: (v) => v as never,
            parseOutput: (v) => v as never,
          }),
        };
        controlCaps = createControlCapabilities<Actor, Ctx>(
          {
            journal,
            clock,
            executor: { owner: "e2e-worker" },
            isRevoked: fence.isRevoked,
            policy: {
              identify: (actor) => actor.id,
              request: () => ({ allow: true }),
              approve: () => ({ allow: true }),
              grant: () => ({ allow: true, expiresAt: 99_999_999 }),
              execute: () => ({ allow: true }),
              preflight: () => {},
              reconcile: () => ({ allow: true }),
            },
          },
          controlHost,
          { interactionIds: ["docs.edit"], tenant: { kind: "doc", id: "workspace" } },
        );
        return contributeControlRequests(compiled, controlCaps.requester, {
          docs__editDoc: {
            interaction: handles.docs.editDoc,
            control: resolvedControl,
            executionRealizationId: "exec:docs.edit:1",
            actor: (ctx) => ({ id: ctx.actorId }),
            revocationKey: (ctx) => ctx.rootId,
          },
        });
      },
      callers: {
        peer: {
          admit: () => true,
          select: {
            docs: docsModule.select({
              direct: ["readDoc", "purgeDoc"],
              request: ["editDoc"],
            }),
          },
        },
      },
    });

    const binding = host.bindings.peer!.docs!;
    const waistHost = exposeBoundaryOnWaist(binding, {
      context: () => ({ actorId: "peer-1", rootId: "root-alpha" }),
    });
    const waistTransport = createBoundaryWaistTransport(
      {
        name: "in-memory-waist",
        send: (packet) => waistHost.receive(packet),
      },
      "host-peer",
      {
        capId: "cap:docs:1",
        issuer: "peer:host",
        subject: "peer:caller",
        bindingDigest: binding.manifest.bindingDigest,
        expiresAt: Date.now() + 60_000,
        scope: ["docs.*"],
      },
    );

    // 1. Waist host handles missing `cap` (undefined) cleanly without throwing TypeError
    const noCapReceipt = await waistHost.receive({
      v: 1,
      id: "pkt-no-cap",
      kind: "invoke",
      payload: { op: "boundary.manifest/v1" },
    } as unknown as WaistPacket);
    expect(noCapReceipt.status).toBe("manifest");

    // 2. Lifted createRemoteSession over Waist transport
    const session = createRemoteSession({
      transport: waistTransport,
      expectedInstallationId: "inst-e2e-1",
      maxAgeMs: 60_000,
    });
    const readHandle = host.projections.peer!.docs!.handles.readDoc!;
    const editHandle = host.projections.peer!.docs!.handles.editDoc!;
    const initial = await session.invoke(
      { interactionId: "docs.read", mode: "direct", expectedContractDigest: readHandle.contractDigest },
      { id: "d1" },
    );
    expect(initial.result).toEqual({ kind: "returned", value: { rev: 1, text: "initial" } });

    // 3. W5 idempotency + W6 preconditions over Waist session -> Control approve -> grant -> execute
    const p1 = await session.invoke(
      { interactionId: "docs.edit", mode: "request", expectedContractDigest: editHandle.contractDigest },
      { id: "d1", text: "updated-v2" },
      { requestMeta: { idempotencyKey: "cmd-e2e-1", preconditions: { expectedRev: 1 } } },
    );
    const p1Dup = await session.invoke(
      { interactionId: "docs.edit", mode: "request", expectedContractDigest: editHandle.contractDigest },
      { id: "d1", text: "updated-v2" },
      { requestMeta: { idempotencyKey: "cmd-e2e-1", preconditions: { expectedRev: 1 } } },
    );
    expect(p1).toEqual(p1Dup);

    // Approve, grant, and execute -> chained terminal receipt
    const storedProposals = await journal.listProposals();
    expect(storedProposals.length).toBe(1);
    expect(p1.result.kind).toBe("proposed");
    if (p1.result.kind !== "proposed") throw new Error("expected proposed");
    const publicHandle = p1.result.proposal as never;
    await controlCaps.admin.approve(publicHandle, { id: "reviewer" });
    const grant = await controlCaps.admin.grant(publicHandle, { id: "issuer" });
    const execResult = await controlCaps.admin.execute(grant, { id: "exec" }, {
      actorId: "peer-1",
      rootId: "root-alpha",
    });
    expect(execResult.status).toBe("completed");
    const receipts = await journal.listReceipts();
    expect(receipts.length).toBe(1);
    expect(verifyReceiptChain(receipts).ok).toBe(true);

    // 4. W4 B3 regression: missing revocationKey under requireActiveRoot fails CLOSED
    expect(fence.isRevoked(undefined)).toBe(true);
    const keylessCaller = host.connect("peer", { actorId: "peer-1" });
    const keylessResult = await keylessCaller.docs.request.editDoc({ id: "d1", text: "no-root" });
    expect(keylessResult.kind).toBe("fault");
    if (keylessResult.kind === "fault") {
      expect(keylessResult.cause).toBe("revoked");
    }

    // 5. Revoke root-alpha -> Host isRevoked blocks immediately & emits seam-miss:revoked
    await fence.revoke("root-alpha");
    for (let i = 0; i < 3; i += 1) {
      const revokedOutcome = await session.invoke(
        { interactionId: "docs.read", mode: "direct", expectedContractDigest: readHandle.contractDigest },
        { id: "d1" },
      );
      expect(revokedOutcome.certainty).toBe("not-started");
      expect(revokedOutcome.result).toEqual({ kind: "fault", cause: "revoked" });
    }

    // 6. Telemetry aggregator & debt analyzer observe ModuleHost SeamTap E2E
    const agg = createTelemetryAggregator();
    agg.registerOffer({
      manifest: host.projections.peer!.docs!.manifest,
      trustTier: "waist-peer",
      callerName: "peer",
    });
    agg.ingestBatch(ring.drain());
    const report = analyzeBoundaryDebt(agg.snapshot());
    expect(report.completeness.complete).toBe(true);
    expect(
      report.findings.some(
        (f) => f.kind === "overbroad-projection" && (f.narrowingCandidates?.includes("docs.purge") ?? false),
      ),
    ).toBe(true);
    expect(report.findings.some((f) => f.kind === "unmet-demand" && f.source === "seam-miss" && f.reason === "revoked")).toBe(true);

    // 7. verifyFootprint treats `proposed` outcome as early-exit (no false over-declared)
    const tracker = createFootprintTracker();
    const compiled = compileInteractions({ editDoc });
    const fp = verifyFootprint(
      compiled.program.interactions[0]!.contract,
      { id: "d1", text: "x" },
      tracker.snapshot(),
      { outcome: { kind: "proposed" } },
    );
    expect(fp.status).toBe("early-exit");
    expect(fp.earlyExit).toBe(true);
    expect(fp.sound).toBe(true);
  });

  it("B1 + B2 regression: RemoteProtocolRejection sets client interaction phase='stale' on 409 and React kind='protocol'", async () => {
    const compiled = compileInteractions({ readDoc });
    const conflictRejection = new RemoteProtocolRejection({
      code: "STALE_INSTALLATION",
      path: "invocation.installationDigest",
      httpStatus: 409,
    });
    const invalidRejection = new RemoteProtocolRejection({
      code: "INVALID_INVOCATION",
      path: "invocation.requestMeta",
      httpStatus: 400,
    });

    // B2: React describeInteractionError never classifies not-started RemoteProtocolRejection as "unknown"
    expect(describeInteractionError(conflictRejection).kind).toBe("protocol");
    expect(describeInteractionError(invalidRejection).kind).toBe("protocol");

    // B1: Client createInteraction transitions to phase="stale" & availability="stale" on conflict rejection
    const docsOnly = defineModule({ readDoc });
    const host = createModuleHost({
      installationId: "inst-b1",
      realizationVersion: "1",
      modules: {
        docs: docsOnly.install<void>({
          handlers: { readDoc: async () => ({ rev: 1, text: "ok" }) },
        }),
      },
      callers: {
        web: {
          admit: () => true,
          select: { docs: docsOnly.select({ direct: ["readDoc"] }) },
        },
      },
    });
    const manifest = host.bindings.web!.docs!.manifest;
    const client = createProjectionClient({
      async inspect() {
        return manifest;
      },
      async invoke() {
        throw conflictRejection;
      },
    });
    const handle = host.projections.web!.docs!.handles.readDoc!;
    const interaction = createInvocationState(client, handle, "direct");
    await expect(interaction.invoke({ id: "d1" })).rejects.toBe(conflictRejection);
    expect(interaction.getSnapshot().phase).toBe("stale");
    expect(interaction.getSnapshot().availability).toBe("stale");
    interaction.dispose();
    void compiled;
  });
});

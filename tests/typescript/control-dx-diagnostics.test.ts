import { describe, expect, it } from "vitest";
import {
  bindProjection,
  compileInteractions,
  defineInteraction,
  installInteractions,
  projectInteractions,
  realizeDirect,
  realizeRequest,
} from "../../packages/core/host/index";
import {
  b,
  validateSchemaValue,
  type JsonObject,
  type JsonValue,
  type Sha256Digest,
} from "../../packages/core/program/index";
import {
  ControlError,
  createControlCapabilities,
  digestControlRealization,
  getUncertainDiagnostic,
  inspectAttemptLease,
  targetForControl,
  type ControlHook,
  type ControlHost,
  type ControlPolicy,
  type ControlTarget,
} from "../../packages/core/control/index";
import { PUBLIC_EFFECT_RESULT_SCHEMA } from "../../packages/core/control/interaction-schemas";
import { contributeControlRequests } from "../../packages/core/control/host";
import {
  MemoryJournal,
  TestClock,
} from "../../packages/core/control/testing";

const INSTANCE_DIAGNOSTIC_SYMBOL = Symbol.for(
  "@foxworth/boundary/instance-diagnostic",
);

const digest = (value: string): Sha256Digest =>
  `sha256:${value.repeat(64).slice(0, 64)}`;

const baseTarget: ControlTarget = Object.freeze({
  bindingDigest: digest("1"),
  projectionDigest: digest("2"),
  installationId: "dx-app:v1",
  installationDigest: digest("3"),
  expectedProgramDigest: digest("4"),
  actualProgramDigest: digest("4"),
  programDigest: digest("4"),
  interactionId: "jobs.run",
  expectedContractDigest: digest("5"),
  contractDigest: digest("5"),
  requestRealizationId: "jobs:run:req:v1",
  executionRealizationId: "jobs:run:exec:v1",
  controlRealizationDigest: digest("6"),
  controlDigest: digest("7"),
});

const schemaCompiler = {
  compileSchema(schema: unknown) {
    return { contract: schema as JsonObject };
  },
};

function makeHook(options?: {
  readonly applyFails?: boolean;
  readonly reconcileBehavior?: () =>
    | { readonly status: "uncertain" }
    | { readonly status: "completed"; readonly value: { readonly jobId: string; readonly ok: boolean } };
  readonly onReconcile?: () => void;
}): ControlHook<
  { readonly jobId: string },
  { readonly jobId: string; readonly ok: boolean },
  { readonly jobId: string },
  { readonly jobId: string },
  JsonObject,
  JsonObject,
  { readonly tenant: string }
> {
  return {
    realizationDigest: baseTarget.controlRealizationDigest,
    state: { type: "object" },
    preview: { type: "object" },
    plan: ({ input, context }) => ({
      subject: { kind: "job", id: context.tenant },
      baseline: { running: false },
      baselineSummary: "idle",
      effects: [{ kind: "job", action: "start", resource: input.jobId }],
      state: { jobId: input.jobId },
      preview: { jobId: input.jobId },
    }),
    apply: ({ input }) => {
      if (options?.applyFails) {
        throw new Error("worker crashed mid-apply");
      }
      return { jobId: input.jobId, ok: true };
    },
    verify: () => ({ ok: true }),
    reconcile: () => {
      options?.onReconcile?.();
      return options?.reconcileBehavior
        ? options.reconcileBehavior()
        : { status: "uncertain" };
    },
  };
}

function makeAllowPolicy<Actor>(
  identify: (actor: Actor) => string,
): ControlPolicy<Actor> {
  return {
    identify,
    request: () => ({ allow: true }),
    approve: () => ({ allow: true }),
    grant: () => ({ allow: true }),
    execute: () => ({ allow: true }),
    reconcile: () => ({ allow: true }),
    preflight: () => undefined,
  };
}

function makeHost(hook: ControlHook<any, any, any, any, any, any, any>): ControlHost<{ readonly tenant: string }> {
  return {
    inspect: () => ({
      installationId: baseTarget.installationId,
      installationDigest: baseTarget.installationDigest,
      programDigest: baseTarget.programDigest,
    }),
    resolve: (requested) => ({
      target: requested,
      hook,
      parseInput: (v) => v,
      parseState: (v) => v,
      parsePreview: (v) => v,
      parseOutput: (v) => v,
    }),
  };
}

describe("Control DX: actorId identity validation", () => {
  it.each([
    ["undefined", () => undefined as unknown as string, "undefined"],
    ["null", () => null as unknown as string, "null"],
    ["number", () => 42 as unknown as string, "number"],
    ["array", () => ["user-1"] as unknown as string, "array"],
    ["empty string", () => "", '""'],
    ["blank string", () => "   \t ", "blank string"],
  ])(
    "throws CONTROL_POLICY_DENIED at control.actor when policy.identify returns %s",
    async (_label, identify, expectedType) => {
      const hook = makeHook();
      const caps = createControlCapabilities(
        {
          journal: new MemoryJournal(),
          policy: makeAllowPolicy(identify),
          clock: new TestClock(1_000),
          executor: { owner: "exec-1" },
        },
        makeHost(hook),
        { interactionIds: ["jobs.run"], tenant: { kind: "job", id: "tenant-1" } },
      );

      let caught: unknown;
      try {
        await caps.requester.request({
          actor: { id: "user-1" },
          context: { tenant: "tenant-1" },
          target: baseTarget,
          input: { jobId: "job-1" },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ControlError);
      const controlErr = caught as ControlError;
      expect(controlErr.code).toBe("CONTROL_POLICY_DENIED");
      expect(controlErr.path).toBe("control.actor");
      expect(controlErr.message).toContain(expectedType);
    },
  );

  it("reports CONTROL_POLICY_DENIED instead of CONTROL_INVALID_REALIZATION through contributeControlRequests", async () => {
    const jobRun = defineInteraction({
      id: "jobs.run",
      input: b.object({ jobId: b.string() }),
      output: b.object({ jobId: b.string(), ok: b.boolean() }),
    });
    const defs = { jobRun };
    const compiled = compileInteractions(defs);
    const hook = makeHook();
    const resolved = digestControlRealization<{ readonly tenant: string }>(
      schemaCompiler,
      {
        interactionId: "jobs.run",
        contractDigest: compiled.handles.jobRun.contractDigest,
      },
      hook,
    );

    const observedFaults: unknown[] = [];
    let installationRef: {
      readonly installationId: string;
      readonly manifest: {
        readonly installationDigest: Sha256Digest;
        readonly program: { readonly programDigest: Sha256Digest };
      };
    };

    const caps = createControlCapabilities<{ readonly id: string }, { readonly tenant: string }>(
      {
        journal: new MemoryJournal(),
        policy: makeAllowPolicy(() => undefined as unknown as string),
        clock: new TestClock(1_000),
        executor: { owner: "exec-1" },
      },
      {
        inspect: () => ({
          installationId: installationRef.installationId,
          installationDigest: installationRef.manifest.installationDigest,
          programDigest: installationRef.manifest.program.programDigest,
        }),
        resolve: (requested) => ({
          target: requested,
          hook: resolved.hook,
          parseInput: (v) => v,
          parseState: (v) => v,
          parsePreview: (v) => v,
          parseOutput: (v) => v,
        }),
      },
      { interactionIds: ["jobs.run"], tenant: { kind: "job", id: "tenant-1" } },
    );

    const contributions = contributeControlRequests(compiled, caps.requester, {
      jobRun: {
        interaction: compiled.handles.jobRun,
        control: resolved,
        executionRealizationId: "jobs:run:exec:v1",
        actor: () => ({ id: "user-1" }),
      },
    });
    const { installation } = installInteractions<typeof defs, { readonly tenant: string }>(compiled, {
      installationId: "dx-app:v1",
      realizations: {
        jobRun: realizeRequest(contributions, "jobs:run:req:v1"),
      },
    });
    installationRef = installation;

    const projection = projectInteractions(compiled, {
      jobRun: { interaction: compiled.handles.jobRun, modes: ["request"] },
    });
    const bound = bindProjection(projection, installation, {
      admit: () => ({ decision: "allow" }),
      observation: {
        publish(_event, detail) {
          if (detail?.fault?.diagnostic !== undefined) {
            observedFaults.push(detail.fault.diagnostic);
          }
        },
      },
    });
    if (bound.status !== "bound") throw new Error("expected bound projection");

    const outcome = await bound.binding.connect().tryRequest.jobRun(
      { jobId: "job-1" },
      { tenant: "tenant-1" },
    );
    expect(outcome.kind).toBe("fault");
    expect(observedFaults).toHaveLength(1);
    const diagnostic = observedFaults[0] as ControlError;
    expect(diagnostic).toBeInstanceOf(ControlError);
    expect(diagnostic.code).toBe("CONTROL_POLICY_DENIED");
    expect(diagnostic.path).toBe("control.actor");
    expect(diagnostic.message).toContain("undefined");
  });
});

describe("Control DX: rejection-path brand diagnostics", () => {
  function setupCompiled() {
    const jobRun = defineInteraction({
      id: "jobs.run",
      input: b.object({ jobId: b.string() }),
      output: b.object({ jobId: b.string(), ok: b.boolean() }),
    });
    const compiled = compileInteractions({ jobRun });
    const hook = makeHook();
    const resolved = digestControlRealization(
      schemaCompiler,
      {
        interactionId: "jobs.run",
        contractDigest: compiled.handles.jobRun.contractDigest,
      },
      hook,
    );
    const caps = createControlCapabilities(
      {
        journal: new MemoryJournal(),
        policy: makeAllowPolicy((actor: { readonly id: string }) => actor.id),
        clock: new TestClock(1_000),
        executor: { owner: "exec-1" },
      },
      makeHost(hook),
      { interactionIds: ["jobs.run"], tenant: { kind: "job", id: "tenant-1" } },
    );
    return { compiled, resolved, caps };
  }

  it("stamps non-enumerable immutable diagnostic provenance on ControlRequester and ResolvedControl", () => {
    const { resolved, caps } = setupCompiled();

    for (const [artifact, expectedKind] of [
      [caps.requester, "ControlRequester"],
      [resolved, "ResolvedControl"],
    ] as const) {
      expect(Object.isFrozen(artifact)).toBe(true);
      const desc = Reflect.getOwnPropertyDescriptor(
        artifact,
        INSTANCE_DIAGNOSTIC_SYMBOL,
      );
      expect(desc).toBeDefined();
      expect(desc?.enumerable).toBe(false);
      expect(desc?.writable).toBe(false);
      expect(desc?.configurable).toBe(false);
      expect(Object.isFrozen(desc?.value)).toBe(true);
      expect(desc?.value).toMatchObject({
        version: "0.5.0",
        kind: expectedKind,
      });
      expect(typeof desc?.value.instanceId).toBe("string");
      expect(Object.keys(artifact)).not.toContain(
        String(INSTANCE_DIAGNOSTIC_SYMBOL),
      );
      expect(() => JSON.stringify(artifact)).not.toThrow();
    }
  });

  it("keeps genuine forgery and spoofed local instanceId failing closed with CONTROL_INVALID_REALIZATION", () => {
    const { compiled, resolved, caps } = setupCompiled();
    const localRequesterMeta = Reflect.getOwnPropertyDescriptor(
      caps.requester,
      INSTANCE_DIAGNOSTIC_SYMBOL,
    )?.value as { readonly instanceId: string; readonly version: string; readonly kind: string };
    const localResolvedMeta = Reflect.getOwnPropertyDescriptor(
      resolved,
      INSTANCE_DIAGNOSTIC_SYMBOL,
    )?.value as { readonly instanceId: string; readonly version: string; readonly kind: string };

    const forgedRequester = { request: caps.requester.request };
    const spoofedLocalRequester = Object.defineProperty(
      { request: caps.requester.request },
      INSTANCE_DIAGNOSTIC_SYMBOL,
      { value: { ...localRequesterMeta } },
    );
    const throwingGetterRequester = Object.defineProperty(
      { request: caps.requester.request },
      INSTANCE_DIAGNOSTIC_SYMBOL,
      {
        get() {
          throw new Error("boom");
        },
      },
    );
    const hostileProxyRequester = new Proxy(
      { request: caps.requester.request },
      {
        getOwnPropertyDescriptor() {
          throw new Error("proxy trap boom");
        },
      },
    );

    for (const badRequester of [
      forgedRequester,
      spoofedLocalRequester,
      throwingGetterRequester,
      hostileProxyRequester,
    ]) {
      expect(() =>
        contributeControlRequests(compiled, badRequester as never, {
          jobRun: {
            interaction: compiled.handles.jobRun,
            control: resolved,
            executionRealizationId: "jobs:run:exec:v1",
            actor: () => ({ id: "user-1" }),
          },
        }),
      ).toThrowError(
        expect.objectContaining({
          name: "ControlError",
          code: "CONTROL_INVALID_REALIZATION",
          path: "control.requester",
        }),
      );
    }

    const forgedControl = { ...resolved };
    const spoofedLocalControl = Object.defineProperty(
      { ...resolved },
      INSTANCE_DIAGNOSTIC_SYMBOL,
      { value: { ...localResolvedMeta } },
    );

    for (const badControl of [forgedControl, spoofedLocalControl]) {
      expect(() =>
        targetForControl(badControl as never, {
          bindingDigest: baseTarget.bindingDigest,
          projectionDigest: baseTarget.projectionDigest,
          installationId: baseTarget.installationId,
          installationDigest: baseTarget.installationDigest,
          expectedProgramDigest: baseTarget.expectedProgramDigest,
          actualProgramDigest: baseTarget.actualProgramDigest,
          programDigest: baseTarget.programDigest,
          interactionId: compiled.handles.jobRun.interactionId,
          expectedContractDigest: compiled.handles.jobRun.contractDigest,
          contractDigest: compiled.handles.jobRun.contractDigest,
          requestRealizationId: baseTarget.requestRealizationId,
          executionRealizationId: baseTarget.executionRealizationId,
        }),
      ).toThrowError(
        expect.objectContaining({
          name: "ControlError",
          code: "CONTROL_INVALID_REALIZATION",
          path: "control",
        }),
      );
    }
  });

  it("upgrades foreign-instance ControlRequester and ResolvedControl rejections to DUPLICATE_BOUNDARY_INSTANCE", () => {
    const { compiled, resolved, caps } = setupCompiled();

    const foreignRequester = Object.defineProperty(
      { request: caps.requester.request },
      INSTANCE_DIAGNOSTIC_SYMBOL,
      {
        value: Object.freeze({
          instanceId: "boundary:0.3.0:foreign1",
          version: "0.3.0",
          kind: "ControlRequester",
        }),
        enumerable: false,
      },
    );

    let requesterErr: unknown;
    try {
      contributeControlRequests(compiled, foreignRequester as never, {
        jobRun: {
          interaction: compiled.handles.jobRun,
          control: resolved,
          executionRealizationId: "jobs:run:exec:v1",
          actor: () => ({ id: "user-1" }),
        },
      });
    } catch (error) {
      requesterErr = error;
    }

    expect(requesterErr).toBeInstanceOf(ControlError);
    expect((requesterErr as ControlError).code).toBe(
      "DUPLICATE_BOUNDARY_INSTANCE",
    );
    expect((requesterErr as ControlError).path).toBe("control.requester");
    expect((requesterErr as ControlError).message).toContain(
      "boundary:0.3.0:foreign1",
    );
    expect((requesterErr as ControlError).message).toContain("peerDependencies");

    const foreignControl = Object.defineProperty(
      { ...resolved },
      INSTANCE_DIAGNOSTIC_SYMBOL,
      {
        value: Object.freeze({
          instanceId: "boundary:0.3.0:foreign2",
          version: "0.3.0",
          kind: "ResolvedControl",
        }),
        enumerable: false,
      },
    );

    let controlErr: unknown;
    try {
      contributeControlRequests(compiled, caps.requester, {
        jobRun: {
          interaction: compiled.handles.jobRun,
          control: foreignControl as never,
          executionRealizationId: "jobs:run:exec:v1",
          actor: () => ({ id: "user-1" }),
        },
      });
    } catch (error) {
      controlErr = error;
    }

    expect(controlErr).toBeInstanceOf(ControlError);
    expect((controlErr as ControlError).code).toBe("DUPLICATE_BOUNDARY_INSTANCE");
    expect((controlErr as ControlError).path).toBe("control");
    expect((controlErr as ControlError).message).toContain(
      "boundary:0.3.0:foreign2",
    );
  });
});

describe("Control DX: WeakMap attempt-lease reconcile diagnostics", () => {
  function setupLeaseScenario(options?: {
    readonly leaseDurationMs?: number;
    readonly reconcileBehavior?: () =>
      | { readonly status: "uncertain" }
      | { readonly status: "completed"; readonly value: { readonly jobId: string; readonly ok: boolean } };
  }) {
    const journal = new MemoryJournal();
    const clock = new TestClock(1_000);
    let reconcileCalls = 0;
    let currentBehavior = options?.reconcileBehavior;

    const hook = makeHook({
      applyFails: true,
      reconcileBehavior: () =>
        currentBehavior ? currentBehavior() : { status: "uncertain" },
      onReconcile: () => {
        reconcileCalls += 1;
      },
    });
    const caps = createControlCapabilities(
      {
        journal,
        policy: makeAllowPolicy((actor: { readonly id: string }) => actor.id),
        clock,
        executor: { owner: "worker-A" },
        lease: { durationMs: options?.leaseDurationMs ?? 30_000 },
      },
      makeHost(hook),
      { interactionIds: ["jobs.run"], tenant: { kind: "job", id: "tenant-1" } },
    );

    return {
      journal,
      clock,
      caps,
      getReconcileCalls: () => reconcileCalls,
      setReconcileBehavior: (
        fn: () =>
          | { readonly status: "uncertain" }
          | { readonly status: "completed"; readonly value: { readonly jobId: string; readonly ok: boolean } },
      ) => {
        currentBehavior = fn;
      },
      async createUncertainAttempt() {
        const proposal = await caps.requester.request({
          actor: { id: "requester" },
          context: { tenant: "tenant-1" },
          target: baseTarget,
          input: { jobId: "job-42" },
        });
        await caps.admin.approve(proposal, { id: "reviewer" });
        const grant = await caps.admin.grant(proposal, { id: "approver" });
        const result = await caps.admin.execute(
          grant,
          { id: "worker-A" },
          { tenant: "tenant-1" },
        );
        return { proposal, grant, result };
      },
    };
  }

  it("distinguishes active-lease reconcile skips from real hook.reconcile uncertain results while preserving PUBLIC_EFFECT_RESULT_SCHEMA", async () => {
    const scenario = setupLeaseScenario({ leaseDurationMs: 30_000 });
    const { result: execRes } = await scenario.createUncertainAttempt();
    expect(execRes.status).toBe("uncertain");
    if (execRes.status !== "uncertain") throw new Error("expected uncertain");

    scenario.clock.advance(4_000); // now = 5_000, expiresAt = 31_000

    const activeInspection = await inspectAttemptLease(
      scenario.journal,
      execRes.attempt,
      scenario.clock,
    );
    expect(activeInspection).toEqual({
      attemptId: execRes.attempt.id,
      execution: "uncertain",
      verification: "pending",
      owner: "worker-A",
      fence: 1,
      expiresAt: 31_000,
      now: 5_000,
      active: true,
      remainingMs: 26_000,
      reconcilableAt: 31_000,
    });

    const activeRes = await scenario.caps.admin.reconcile(
      execRes.attempt,
      { id: "reconciler" },
      { tenant: "tenant-1" },
    );
    expect(scenario.getReconcileCalls()).toBe(0);
    expect(activeRes.status).toBe("uncertain");
    expect(Object.keys(activeRes).sort()).toEqual(["attempt", "status"]);
    expect(
      validateSchemaValue(
        PUBLIC_EFFECT_RESULT_SCHEMA,
        activeRes as unknown as JsonValue,
        "effectResult",
      ),
    ).toEqual([]);
    expect(getUncertainDiagnostic(activeRes)).toEqual({
      reason: "attempt-lease-active",
      attemptId: execRes.attempt.id,
      leaseOwner: "worker-A",
      leaseExpiresAt: 31_000,
      leaseRemainingMs: 26_000,
      reconcilableAt: 31_000,
    });
    expect(getUncertainDiagnostic(structuredClone(activeRes))).toBeUndefined();

    // Advance clock to exact expiry (31_000): lease is no longer active so hook.reconcile runs
    scenario.clock.advance(26_000);
    const expiredInspection = await inspectAttemptLease(
      scenario.journal,
      execRes.attempt.id,
      scenario.clock,
    );
    expect(expiredInspection).toMatchObject({
      attemptId: execRes.attempt.id,
      active: false,
      remainingMs: 0,
      reconcilableAt: 31_000,
    });

    const expiredRes = await scenario.caps.admin.reconcile(
      execRes.attempt,
      { id: "reconciler" },
      { tenant: "tenant-1" },
    );
    expect(scenario.getReconcileCalls()).toBe(1);
    expect(expiredRes.status).toBe("uncertain");
    expect(
      validateSchemaValue(
        PUBLIC_EFFECT_RESULT_SCHEMA,
        expiredRes as unknown as JsonValue,
        "effectResult",
      ),
    ).toEqual([]);
    expect(getUncertainDiagnostic(expiredRes)).toEqual({
      reason: "reconcile-uncertain",
      attemptId: execRes.attempt.id,
      leaseOwner: "worker-A",
      leaseExpiresAt: 61_000,
    });

    // Advance past second lease (61_000) and resolve via completed reconcile
    scenario.clock.advance(30_000);
    scenario.setReconcileBehavior(() => ({
      status: "completed",
      value: { jobId: "job-42", ok: true },
    }));
    const completedRes = await scenario.caps.admin.reconcile(
      execRes.attempt,
      { id: "reconciler" },
      { tenant: "tenant-1" },
    );
    expect(completedRes.status).toBe("completed");
    expect(getUncertainDiagnostic(completedRes)).toBeUndefined();
    expect(
      validateSchemaValue(
        PUBLIC_EFFECT_RESULT_SCHEMA,
        completedRes as unknown as JsonValue,
        "effectResult",
      ),
    ).toEqual([]);
  });

  it("handles missing attempts, non-object inputs, and throwing hook.reconcile cleanly", async () => {
    const scenario = setupLeaseScenario({ leaseDurationMs: 1_000 });
    expect(getUncertainDiagnostic(null)).toBeUndefined();
    expect(getUncertainDiagnostic(undefined)).toBeUndefined();
    expect(getUncertainDiagnostic({})).toBeUndefined();
    await expect(
      inspectAttemptLease(scenario.journal, "attempt-missing", scenario.clock),
    ).resolves.toBeUndefined();

    const { result: execRes } = await scenario.createUncertainAttempt();
    if (execRes.status !== "uncertain") throw new Error("expected uncertain");
    scenario.clock.advance(1_000);
    scenario.setReconcileBehavior(() => {
      throw new Error("remote query failed");
    });

    const thrownRes = await scenario.caps.admin.reconcile(
      execRes.attempt,
      { id: "reconciler" },
      { tenant: "tenant-1" },
    );
    expect(thrownRes.status).toBe("uncertain");
    expect(getUncertainDiagnostic(thrownRes)).toMatchObject({
      reason: "reconcile-uncertain",
      attemptId: execRes.attempt.id,
    });
    expect(
      validateSchemaValue(
        PUBLIC_EFFECT_RESULT_SCHEMA,
        thrownRes as unknown as JsonValue,
        "effectResult",
      ),
    ).toEqual([]);
  });

  it("shares one LOCAL_INSTANCE_ID across Program, Host, and Control (no false DUPLICATE_BOUNDARY_INSTANCE)", () => {
    const scenario = setupLeaseScenario({ leaseDurationMs: 1_000 });
    const compiled = compileInteractions({
      deploy: defineInteraction({
        id: "jobs.run",
        input: b.object({ jobId: b.string() }),
        output: b.object({ jobId: b.string(), ok: b.boolean() }),
      }),
    });
    const control = digestControlRealization(
      schemaCompiler,
      {
        interactionId: compiled.handles.deploy.interactionId,
        contractDigest: compiled.handles.deploy.contractDigest,
      },
      makeHook(),
    );
    const directRealization = realizeDirect(async () => ({ released: true }), "rel:direct:v1");

    // Host checks receiving a same-instance Control artifact must keep their fallback codes.
    expect(() =>
      realizeRequest(scenario.caps.requester as never, "rel:req:v1"),
    ).toThrowError(expect.objectContaining({ code: "INVALID_REQUEST_BINDING" }));

    expect(() =>
      installInteractions(compiled, {
        installationId: "install:mixup:v1",
        realizations: {
          deploy: control as never,
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_INSTALLATION" }));

    // Control checks receiving a same-instance Host artifact must keep CONTROL_INVALID_REALIZATION.
    expect(() =>
      contributeControlRequests(compiled, scenario.caps.requester, {
        deploy: {
          interaction: compiled.handles.deploy,
          control: directRealization as never,
          executionRealizationId: "rel:deploy:exec:v1",
          actor: () => ({ id: "alice" }),
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "CONTROL_INVALID_REALIZATION" }));

    expect(() =>
      contributeControlRequests(compiled, directRealization as never, {
        deploy: {
          interaction: compiled.handles.deploy,
          control,
          executionRealizationId: "rel:deploy:exec:v1",
          actor: () => ({ id: "alice" }),
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "CONTROL_INVALID_REALIZATION" }));
  });
});

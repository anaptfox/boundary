import { describe, expect, it } from "vitest";
import {
  HostError,
  InteractionFault,
  admitAll,
  bindProjection,
  compileInteractions,
  createModuleHost,
  declaredInteractionError,
  defineInteraction,
  defineModule,
  getHostFaultDiagnostic,
  implementInteractions,
  installInteractions,
  projectInteractions,
  realizeDirect,
  realizeRequest,
  realizeRequests,
  restrictBinding,
  unwrapOutcome,
  type HostFaultEvent,
  type InteractionInstallation,
} from "@foxworth/boundary";
import {
  b,
  portableSchema,
  type JsonValue,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import {
  DIAGNOSTIC_PROVENANCE_SYMBOL,
  LOCAL_INSTANCE_ID,
  readForeignProvenance,
} from "../../packages/core/program/instance-diagnostic";
import {
  createControlCapabilities,
  digestControlRealization,
  type ControlHook,
  type ControlPolicy,
} from "@foxworth/boundary/control";
import { contributeControlRequests } from "@foxworth/boundary/control/host";
import { createHandoffInvocation, executeHandoff } from "@foxworth/boundary/handoff";
import { MemoryJournal, TestClock } from "../../packages/core/control/testing";

const DIGEST_DEPLOY: Sha256Digest = `sha256:${"a".repeat(64)}`;
const DIGEST_ROLLBACK: Sha256Digest = `sha256:${"b".repeat(64)}`;

function foreignStamp(
  target: object,
  kind: string,
  instanceId = "boundary:0.3.0:foreign01",
  version = "0.3.0",
) {
  Object.defineProperty(target, DIAGNOSTIC_PROVENANCE_SYMBOL, {
    value: Object.freeze({ instanceId, version, kind }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return target;
}

function createReleaseContract() {
  const StatusInput = b.object({ env: b.string() });
  const StatusOutput = b.object({ env: b.string(), activeVersion: b.string() });
  const DeployInput = b.object({ env: b.string(), version: b.string() });
  const DeployOutput = b.object({ deployed: b.string() });
  const RollbackInput = b.object({ env: b.string(), targetVersion: b.string() });
  const RollbackOutput = b.object({ rolledBackTo: b.string() });

  return {
    readStatus: defineInteraction({
      id: "release.status",
      input: StatusInput,
      output: StatusOutput,
      reads: ["releases"],
    }),
    deployRelease: defineInteraction({
      id: "release.deploy",
      input: DeployInput,
      output: DeployOutput,
      changes: ["releases"],
    }),
    rollbackRelease: defineInteraction({
      id: "release.rollback",
      input: RollbackInput,
      output: RollbackOutput,
      changes: ["releases"],
    }),
  } as const;
}

const allowAllPolicy: ControlPolicy<{ readonly id: string }> = {
  identify: (actor) => actor.id,
  request: () => ({ allow: true }),
  approve: () => ({ allow: true }),
  grant: () => ({ allow: true }),
  execute: () => ({ allow: true }),
  reconcile: () => ({ allow: true }),
  preflight: () => undefined,
};

const identitySchemaCompiler = {
  compileSchema: (schema: any) => ({ contract: schema }),
};

function createReleaseControlHooks(state: Record<string, string> = { prod: "1.0.0" }) {
  const deployHook: ControlHook<any, any, any, any> = {
    realizationDigest: DIGEST_DEPLOY,
    state: b.object({ target: b.string() }),
    preview: b.object({ summary: b.string() }),
    plan: ({ input }: { input: { env: string; version: string } }) => ({
      subject: { kind: "env", id: input.env },
      baseline: { activeVersion: state[input.env] ?? "none" },
      baselineSummary: `active=${state[input.env] ?? "none"}`,
      effects: [{ kind: "deploy", action: "set", resource: input.env }],
      state: { target: input.version },
      preview: { summary: `deploy ${input.version} to ${input.env}` },
    }),
    apply: ({ input }: { input: { env: string; version: string } }) => {
      state[input.env] = input.version;
      return { deployed: input.version };
    },
    verify: () => ({ ok: true }),
    reconcile: () => ({ status: "uncertain" }),
  };
  const rollbackHook: ControlHook<any, any, any, any> = {
    realizationDigest: DIGEST_ROLLBACK,
    state: b.object({ target: b.string() }),
    preview: b.object({ summary: b.string() }),
    plan: ({ input }: { input: { env: string; targetVersion: string } }) => ({
      subject: { kind: "env", id: input.env },
      baseline: { activeVersion: state[input.env] ?? "none" },
      baselineSummary: `active=${state[input.env] ?? "none"}`,
      effects: [{ kind: "rollback", action: "revert", resource: input.env }],
      state: { target: input.targetVersion },
      preview: { summary: `rollback ${input.env} to ${input.targetVersion}` },
    }),
    apply: ({ input }: { input: { env: string; targetVersion: string } }) => {
      state[input.env] = input.targetVersion;
      return { rolledBackTo: input.targetVersion };
    },
    verify: () => ({ ok: true }),
    reconcile: () => ({ status: "uncertain" }),
  };
  return { state, deployHook, rollbackHook };
}

describe("zero-trust-regression brand diagnostics (DUPLICATE_BOUNDARY_INSTANCE)", () => {
  it("stamps capability/definition objects non-enumerably and keeps PortableSchema symbol-free", () => {
    const schema = b.object({ ok: b.boolean() });
    const literalSchema = portableSchema({ type: "string" });
    expect(Object.getOwnPropertySymbols(schema)).toEqual([]);
    expect(Object.getOwnPropertySymbols(literalSchema)).toEqual([]);
    expect(Object.isFrozen(schema)).toBe(true);
    expect(readForeignProvenance(schema)).toBeUndefined();
    expect(readForeignProvenance(literalSchema)).toBeUndefined();

    const def = defineInteraction({ id: "brand.check", output: schema });
    expect(Object.keys(def)).not.toContain(DIAGNOSTIC_PROVENANCE_SYMBOL);
    expect(JSON.stringify(def)).not.toContain(LOCAL_INSTANCE_ID);
    const desc = Reflect.getOwnPropertyDescriptor(def, DIAGNOSTIC_PROVENANCE_SYMBOL);
    expect(desc?.enumerable).toBe(false);
    expect(desc?.writable).toBe(false);
    expect(desc?.configurable).toBe(false);
    expect(desc?.value).toMatchObject({
      instanceId: LOCAL_INSTANCE_ID,
      kind: "InteractionDefinition",
    });
    expect(readForeignProvenance(def)).toBeUndefined();
  });

  it("throws original forgery codes for genuine forgeries, local instanceId spoofing, and hostile getters", () => {
    const plainForge = { id: "forged.op", output: b.string() };
    expect(() => compileInteractions({ forged: plainForge as any })).toThrowError(
      expect.objectContaining({ code: "FORGED_DEFINITION", path: "interactions.forged" }),
    );
    expect(() => declaredInteractionError(plainForge as any, "E", {})).toThrowError(
      expect.objectContaining({ code: "FORGED_DEFINITION" }),
    );

    // Attacker steals OUR OWN LOCAL_INSTANCE_ID onto a forged plain object
    const localSpoof = foreignStamp(
      { id: "spoof.op", output: b.string() },
      "InteractionDefinition",
      LOCAL_INSTANCE_ID,
    );
    expect(readForeignProvenance(localSpoof)).toBeUndefined();
    expect(() => compileInteractions({ spoof: localSpoof as any })).toThrowError(
      expect.objectContaining({ code: "FORGED_DEFINITION", path: "interactions.spoof" }),
    );

    // Attacker attaches a throwing getter on DIAGNOSTIC_PROVENANCE_SYMBOL
    const throwingGetter = {};
    Object.defineProperty(throwingGetter, DIAGNOSTIC_PROVENANCE_SYMBOL, {
      get() {
        throw new Error("boom from hostile getter");
      },
    });
    expect(readForeignProvenance(throwingGetter)).toBeUndefined();
    expect(() => compileInteractions({ evil: throwingGetter as any })).toThrowError(
      expect.objectContaining({ code: "FORGED_DEFINITION", path: "interactions.evil" }),
    );

    // Attacker passes a Proxy whose getOwnPropertyDescriptor trap throws
    const hostileProxy = new Proxy({}, {
      getOwnPropertyDescriptor() {
        throw new Error("proxy trap exploded");
      },
    });
    expect(readForeignProvenance(hostileProxy)).toBeUndefined();
    expect(() => compileInteractions({ proxy: hostileProxy as any })).toThrowError(
      expect.objectContaining({ code: "FORGED_DEFINITION", path: "interactions.proxy" }),
    );

    // Same-instance spoofed compiled / installation / projection / requests / implementations
    const spoofedCompiled = foreignStamp({}, "CompiledInteractions", LOCAL_INSTANCE_ID);
    expect(() => installInteractions(spoofedCompiled as any, { installationId: "x", realizations: {} })).toThrowError(
      expect.objectContaining({ code: "INVALID_INSTALLATION", path: "compiled" }),
    );
    expect(() => projectInteractions(spoofedCompiled as any, {})).toThrowError(
      expect.objectContaining({ code: "INVALID_INSTALLATION", path: "compiled" }),
    );
    const spoofedReqContrib = foreignStamp({}, "ControlRequestContributions", LOCAL_INSTANCE_ID);
    expect(() => realizeRequest(spoofedReqContrib as any, "rel:x:v1")).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST_BINDING", path: "requests" }),
    );
  });

  it("reports DUPLICATE_BOUNDARY_INSTANCE with both instance IDs, versions, and peerDependencies remediation across all rejection paths", () => {
    const foreignId = "boundary:0.2.9:deadbeef";
    const defs = createReleaseContract();
    const compiled = compileInteractions(defs);
    const { installation } = installInteractions(compiled, {
      installationId: "inst:v1",
      realizations: {
        readStatus: realizeDirect(() => ({ env: "prod", activeVersion: "1.0.0" }), "rel:read:v1"),
      },
    });
    const projection = projectInteractions(compiled, { readStatus: "direct" });
    const bound = bindProjection(projection, installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound");

    const expectDuplicateError = (fn: () => unknown, expectedKind: string, expectedPath: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HostError);
      const hostErr = caught as HostError;
      expect(hostErr.code).toBe("DUPLICATE_BOUNDARY_INSTANCE");
      expect(hostErr.path).toBe(expectedPath);
      expect(hostErr.message).toContain(LOCAL_INSTANCE_ID);
      expect(hostErr.message).toContain(foreignId);
      expect(hostErr.message).toContain("v0.2.9");
      expect(hostErr.message).toContain(expectedKind);
      expect(hostErr.message).toContain("peerDependencies");
    };

    // 1. InteractionDefinition (definition-snapshot.ts + compile lowering + declaredInteractionError)
    const foreignDef = foreignStamp({ id: "foreign.op" }, "InteractionDefinition", foreignId, "0.2.9");
    expectDuplicateError(
      () => compileInteractions({ op: foreignDef as any }),
      "InteractionDefinition",
      "interactions.op",
    );
    expectDuplicateError(
      () => compileInteractions({ op: {} }, { lower: () => foreignDef as any }),
      "InteractionDefinition",
      "lowering.op",
    );
    expectDuplicateError(
      () => declaredInteractionError(foreignDef as any, "E", {}),
      "InteractionDefinition",
      "declaredInteractionError.definition",
    );

    // 2. PortableSchema (schema-adapters.ts)
    const foreignSchema = foreignStamp({ type: "string" }, "PortableSchema", foreignId, "0.2.9");
    const defWithForeignSchema = defineInteraction({
      id: "schema.foreign",
      output: foreignSchema as any,
    });
    expectDuplicateError(
      () => compileInteractions({ op: defWithForeignSchema }),
      "PortableSchema",
      "schema.foreign.output",
    );

    // 3. CompiledInteractions (compiled-state.ts)
    const foreignCompiled = foreignStamp({}, "CompiledInteractions", foreignId, "0.2.9");
    expectDuplicateError(
      () => installInteractions(foreignCompiled as any, { installationId: "x", realizations: {} }),
      "CompiledInteractions",
      "compiled",
    );

    // 4. InteractionHandle (projection.ts + install.ts + request-contributions.ts)
    const foreignHandle = foreignStamp(
      { interactionId: "release.status", contractDigest: compiled.handles.readStatus.contractDigest, inputArity: 1 },
      "InteractionHandle",
      foreignId,
      "0.2.9",
    );
    expectDuplicateError(
      () => projectInteractions(compiled, { readStatus: { interaction: foreignHandle as any, modes: ["direct"] } }),
      "InteractionHandle",
      "selections.readStatus.interaction",
    );

    // 5. InteractionImplementations (implement.ts)
    const foreignImpls = foreignStamp({}, "InteractionImplementations", foreignId, "0.2.9");
    expectDuplicateError(
      () => installInteractions(compiled, {
        installationId: "inst:impls",
        implementations: foreignImpls as any,
        realizationIds: {},
      }),
      "InteractionImplementations",
      "implementations",
    );

    // 6. ControlRequestContributions (request-contributions.ts + realizations.ts)
    const foreignContrib = foreignStamp({}, "ControlRequestContributions", foreignId, "0.2.9");
    expectDuplicateError(
      () => realizeRequest(foreignContrib as any, "rel:req:v1"),
      "ControlRequestContributions",
      "requests",
    );
    expectDuplicateError(
      () => realizeRequests(foreignContrib as any, {}),
      "ControlRequestContributions",
      "requests",
    );

    // 7. InteractionInstallation (install.ts + binding.ts)
    const foreignInst = foreignStamp({}, "InteractionInstallation", foreignId, "0.2.9");
    expectDuplicateError(
      () => bindProjection(projection, foreignInst as any, { admit: admitAll }),
      "InteractionInstallation",
      "installation",
    );

    // 8. Projection (projection-state.ts)
    const foreignProj = foreignStamp({}, "Projection", foreignId, "0.2.9");
    expectDuplicateError(
      () => bindProjection(foreignProj as any, installation, { admit: admitAll }),
      "Projection",
      "projection",
    );

    // 9. ProjectionBinding (binding-state.ts)
    const foreignBinding = foreignStamp({}, "ProjectionBinding", foreignId, "0.2.9");
    expectDuplicateError(
      () => restrictBinding(foreignBinding as any, { projection, admit: admitAll }),
      "ProjectionBinding",
      "binding",
    );
  });

  it("never silently drops foreign or malformed realizations in installInteractions", () => {
    const defs = createReleaseContract();
    const compiled = compileInteractions(defs);
    const validDirect = realizeDirect(() => ({ env: "prod", activeVersion: "1.0.0" }), "rel:read:v1");

    // Foreign DirectRealization passed directly in realizations map
    const foreignDirect = foreignStamp(
      { kind: "direct", handler: () => ({}), realizationId: "rel:foreign:v1" },
      "DirectRealization",
      "boundary:0.3.0:copyA",
    );
    expect(() =>
      installInteractions(compiled, {
        installationId: "inst:drop-check:1",
        realizations: { readStatus: foreignDirect as any },
      }),
    ).toThrowError(expect.objectContaining({ code: "DUPLICATE_BOUNDARY_INSTANCE", path: "realizations.readStatus" }));

    // Foreign RequestRealization inside { request: foreignRequest }
    const foreignReq = foreignStamp(
      { kind: "request", realizationId: "rel:foreign:req:v1", contribution: {} },
      "RequestRealization",
      "boundary:0.3.0:copyA",
    );
    expect(() =>
      installInteractions(compiled, {
        installationId: "inst:drop-check:2",
        realizations: { deployRelease: { direct: validDirect as any, request: foreignReq as any } },
      }),
    ).toThrowError(expect.objectContaining({ code: "DUPLICATE_BOUNDARY_INSTANCE", path: "realizations.deployRelease.request" }));

    // Malformed objects that previously fell through isRealizationPair() and installed 0 modes silently
    for (const malformed of [
      { foo: 1 },
      {},
      { direct: undefined, request: undefined },
      { direct: validDirect, extra: "nope" },
      42,
      null,
      [],
    ]) {
      expect(() =>
        installInteractions(compiled, {
          installationId: "inst:malformed",
          realizations: { readStatus: malformed as any },
        }),
      ).toThrowError(expect.objectContaining({ code: "INVALID_INSTALLATION" }));
    }
  });
});

describe("realizeRequests, realizeRequest(..., alias), and createModuleHost Control seam", () => {
  it("realizes multiple Control requests from a single contributeControlRequests call and runs full lifecycle", async () => {
    const defs = createReleaseContract();
    const compiled = compileInteractions(defs);
    const { state, deployHook, rollbackHook } = createReleaseControlHooks();
    const deployControl = digestControlRealization(
      identitySchemaCompiler,
      { interactionId: "release.deploy", contractDigest: compiled.handles.deployRelease.contractDigest },
      deployHook,
    );
    const rollbackControl = digestControlRealization(
      identitySchemaCompiler,
      { interactionId: "release.rollback", contractDigest: compiled.handles.rollbackRelease.contractDigest },
      rollbackHook,
    );

    const journal = new MemoryJournal();
    const clock = new TestClock(10_000);
    let installationRef: InteractionInstallation<{ principal: string }> | undefined;
    const caps = createControlCapabilities<{ readonly id: string }, { principal: string }>(
      { journal, policy: allowAllPolicy, clock, executor: { owner: "exec-1" } },
      {
        inspect: () => ({
          installationId: installationRef!.installationId,
          installationDigest: installationRef!.manifest.installationDigest,
          programDigest: installationRef!.manifest.program.programDigest,
        }),
        resolve: (target) => ({
          target,
          hook: target.interactionId === "release.deploy" ? deployControl.hook : rollbackControl.hook,
          parseInput: (v) => v,
          parseState: (v) => v,
          parsePreview: (v) => v,
          parseOutput: (v) => v,
        }),
      },
      { interactionIds: ["release.deploy", "release.rollback"], tenant: { kind: "env", id: "prod" } },
    );

    const contributions = contributeControlRequests(compiled, caps.requester, {
      deployRelease: {
        interaction: compiled.handles.deployRelease,
        control: deployControl,
        executionRealizationId: "rel:deploy:exec:v1",
        actor: (ctx) => ({ id: ctx.principal }),
      },
      rollbackRelease: {
        interaction: compiled.handles.rollbackRelease,
        control: rollbackControl,
        executionRealizationId: "rel:rollback:exec:v1",
        actor: (ctx) => ({ id: ctx.principal }),
      },
    });

    // Without alias, multi-entry contribution fails explicitly
    expect(() => realizeRequest(contributions, "rel:deploy:req:v1")).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST_BINDING", path: "realizeRequest" }),
    );
    // Unknown alias fails explicitly
    expect(() => realizeRequest(contributions, "rel:deploy:req:v1", "missing")).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST_BINDING", path: "realizeRequest.missing" }),
    );
    // Explicit 3rd arg alias works
    const singleDeploy = realizeRequest(contributions, "rel:deploy:req:v1", "deployRelease");
    expect(singleDeploy.realizationId).toBe("rel:deploy:req:v1");

    // realizeRequests validates complete coverage
    expect(() => realizeRequests(contributions, { deployRelease: "rel:deploy:req:v1" })).toThrowError(
      expect.objectContaining({ code: "REALIZATION_COVERAGE_MISMATCH", path: "realizeRequests" }),
    );
    expect(() =>
      realizeRequests(contributions, {
        deployRelease: "rel:deploy:req:v1",
        rollbackRelease: "rel:rollback:req:v1",
        readStatus: "rel:extra:v1",
      } as any),
    ).toThrowError(
      expect.objectContaining({ code: "REALIZATION_COVERAGE_MISMATCH", path: "realizeRequests" }),
    );

    const reqs = realizeRequests(contributions, {
      deployRelease: "rel:deploy:req:v1",
      rollbackRelease: "rel:rollback:req:v1",
    });

    const { installation } = installInteractions<typeof defs, { principal: string }>(compiled, {
      installationId: "release-app:v1",
      realizations: {
        readStatus: realizeDirect(
          (input) => ({ env: input.env, activeVersion: state[input.env] ?? "none" }),
          "rel:status:direct:v1",
        ),
        deployRelease: {
          direct: realizeDirect((input) => {
            state[input.env] = input.version;
            return { deployed: input.version };
          }, "rel:deploy:direct:v1"),
          request: reqs.deployRelease,
        },
        rollbackRelease: reqs.rollbackRelease,
      },
    });
    installationRef = installation;

    const projection = projectInteractions(compiled, {
      readStatus: { interaction: compiled.handles.readStatus, modes: ["direct"] },
      deployRelease: { interaction: compiled.handles.deployRelease, modes: ["direct", "request"] },
      rollbackRelease: { interaction: compiled.handles.rollbackRelease, modes: ["request"] },
    });
    const bound = bindProjection(projection, installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound");
    const caller = bound.binding.connect();

    const proposal = await caller.requests.deployRelease({ env: "prod", version: "2.0.0" }, { principal: "alice" });
    await caps.admin.approve(proposal as any, { id: "approver-1" });
    const deployGrant = await caps.admin.grant(proposal as any, { id: "granter-1" });
    const exec = await caps.admin.execute(deployGrant, { id: "exec-1" }, { principal: "exec-1" });
    expect(exec.status).toBe("completed");
    expect(state.prod).toBe("2.0.0");

    // Request-only rollback works without any dummy direct handler
    const rbProposal = await caller.requests.rollbackRelease(
      { env: "prod", targetVersion: "1.0.0" },
      { principal: "alice" },
    );
    await caps.admin.approve(rbProposal as any, { id: "approver-1" });
    const rbGrant = await caps.admin.grant(rbProposal as any, { id: "granter-1" });
    const rbExec = await caps.admin.execute(rbGrant, { id: "exec-1" }, { principal: "exec-1" });
    expect(rbExec.status).toBe("completed");
    expect(state.prod).toBe("1.0.0");
  });

  it("supports contributeRequests, observation, and onFault in createModuleHost while keeping Host Control-free", async () => {
    const defs = createReleaseContract();
    const releases = defineModule(defs);
    const { state, deployHook, rollbackHook } = createReleaseControlHooks();
    const journal = new MemoryJournal();
    const clock = new TestClock(20_000);
    const observedEvents: Array<{ interactionId: string; mode: string; faultCause?: string }> = [];
    const faultEvents: HostFaultEvent<{ principal: string }>[] = [];
    let caps!: ReturnType<typeof createControlCapabilities<{ readonly id: string }, { principal: string }>>;

    const host = createModuleHost({
      installationId: "release-module-host:v1",
      realizationVersion: "v1",
      observation: {
        publish(event, detail) {
          observedEvents.push({
            interactionId: event.interactionId,
            mode: event.mode,
            ...(detail?.fault ? { faultCause: detail.fault.cause } : {}),
          });
        },
      },
      onFault(diagnostic) {
        faultEvents.push(diagnostic);
      },
      modules: {
        releases: releases.install<{ principal: string }>({
          handlers: {
            readStatus: (input) => ({ env: input.env, activeVersion: state[input.env] ?? "none" }),
            deployRelease: (input) => {
              state[input.env] = input.version;
              return { deployed: input.version };
            },
          },
        }),
      },
      contributeRequests: ({ compiled, handles, getInstallation }) => {
        // Calling getInstallation before installation completes fails explicitly
        expect(() => getInstallation()).toThrowError(
          expect.objectContaining({ code: "INVALID_INSTALLATION" }),
        );
        const deployControl = digestControlRealization(
          identitySchemaCompiler,
          { interactionId: "release.deploy", contractDigest: handles.releases.deployRelease.contractDigest },
          deployHook,
        );
        const rollbackControl = digestControlRealization(
          identitySchemaCompiler,
          { interactionId: "release.rollback", contractDigest: handles.releases.rollbackRelease.contractDigest },
          rollbackHook,
        );
        caps = createControlCapabilities(
          { journal, policy: allowAllPolicy, clock, executor: { owner: "exec-1" } },
          {
            inspect: () => {
              const inst = getInstallation();
              return {
                installationId: inst.installationId,
                installationDigest: inst.manifest.installationDigest,
                programDigest: inst.manifest.program.programDigest,
              };
            },
            resolve: (target) => ({
              target,
              hook: target.interactionId === "release.deploy" ? deployControl.hook : rollbackControl.hook,
              parseInput: (v) => v,
              parseState: (v) => v,
              parsePreview: (v) => v,
              parseOutput: (v) => v,
            }),
          },
          { interactionIds: ["release.deploy", "release.rollback"], tenant: { kind: "env", id: "prod" } },
        );
        return contributeControlRequests(compiled, caps.requester, {
          releases__deployRelease: {
            interaction: handles.releases.deployRelease,
            control: deployControl,
            executionRealizationId: "rel:deploy:exec:v1",
            actor: (ctx) => ({ id: ctx.principal }),
          },
          releases__rollbackRelease: {
            interaction: handles.releases.rollbackRelease,
            control: rollbackControl,
            executionRealizationId: "rel:rollback:exec:v1",
            actor: (ctx) => ({ id: ctx.principal }),
          },
        });
      },
      callers: {
        operator: {
          select: {
            releases: releases.select({
              direct: ["readStatus", "deployRelease"],
              request: ["deployRelease", "rollbackRelease"],
            }),
          },
          admit: () => true,
        },
      },
    });

    const api = host.connect("operator", { principal: "op-1" });
    const status = await api.releases.direct.readStatus({ env: "prod" });
    expect(status).toEqual({ kind: "ok", value: { env: "prod", activeVersion: "1.0.0" }, certainty: "completed" });

    const reqOut = await api.releases.request.rollbackRelease({ env: "prod", targetVersion: "0.9.0" });
    expect(reqOut.kind).toBe("proposed");
    if (reqOut.kind !== "proposed") throw new Error("expected proposed");
    const proposal = reqOut.proposal;
    await caps.admin.approve(proposal as any, { id: "approver-1" });
    const grant = await caps.admin.grant(proposal as any, { id: "granter-1" });
    const applied = await caps.admin.execute(grant, { id: "exec-1" }, { principal: "exec-1" });
    expect(applied.status).toBe("completed");
    expect(state.prod).toBe("0.9.0");
    expect(observedEvents).toHaveLength(2);
    expect(faultEvents).toHaveLength(0);
    host.revoke();

    // Duplicate request realization via both module.install({ requests }) and contributeRequests fails closed
    expect(() =>
      createModuleHost({
        installationId: "dup-req-mod:v1",
        realizationVersion: "v1",
        modules: {
          releases: releases.install<{ principal: string }>({
            requests: {
              deployRelease: {
                controlDigest: DIGEST_DEPLOY,
                previewSchema: b.object({ summary: b.string() }),
                request: () => ({ summary: "stub" }),
              },
            },
          }),
        },
        contributeRequests: ({ compiled, handles }) =>
          contributeControlRequests(compiled, caps.requester, {
            releases__deployRelease: {
              interaction: handles.releases.deployRelease,
              control: digestControlRealization(
                identitySchemaCompiler,
                { interactionId: "release.deploy", contractDigest: handles.releases.deployRelease.contractDigest },
                deployHook,
              ),
              executionRealizationId: "rel:deploy:exec:v1",
              actor: (ctx) => ({ id: ctx.principal }),
            },
          }),
        callers: {
          operator: {
            select: { releases: releases.select({ request: ["deployRelease"] }) },
            admit: () => true,
          },
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "DUPLICATE_REALIZATION" }));
  });
});

describe("wire-safe WeakMap fault diagnostics (getHostFaultDiagnostic + onFault)", () => {
  it("populates getHostFaultDiagnostic unconditionally while preserving exact sanitized executeHandoff wire behavior", async () => {
    const defs = { deployRelease: createReleaseContract().deployRelease };
    const compiled = compileInteractions(defs);
    const { deployHook } = createReleaseControlHooks();
    const deployControl = digestControlRealization(
      identitySchemaCompiler,
      { interactionId: "release.deploy", contractDigest: compiled.handles.deployRelease.contractDigest },
      deployHook,
    );
    const journal = new MemoryJournal();
    const clock = new TestClock(30_000);
    let installationRef!: InteractionInstallation<{ principal: string }>;
    const throwingPolicy: ControlPolicy<{ readonly id: string }> = {
      ...allowAllPolicy,
      identify: () => {
        throw new Error("secret-host-db-connection-string: postgres://user:pass@internal");
      },
    };
    const caps = createControlCapabilities<{ readonly id: string }, { principal: string }>(
      { journal, policy: throwingPolicy, clock, executor: { owner: "exec-1" } },
      {
        inspect: () => ({
          installationId: installationRef.installationId,
          installationDigest: installationRef.manifest.installationDigest,
          programDigest: installationRef.manifest.program.programDigest,
        }),
        resolve: (target) => ({
          target,
          hook: deployControl.hook,
          parseInput: (v) => v,
          parseState: (v) => v,
          parseOutput: (v) => v,
          parsePreview: (v) => v,
        }),
      },
      { interactionIds: ["release.deploy"], tenant: { kind: "env", id: "prod" } },
    );

    const contributions = contributeControlRequests(compiled, caps.requester, {
      deployRelease: {
        interaction: compiled.handles.deployRelease,
        control: deployControl,
        executionRealizationId: "rel:deploy:exec:v1",
        actor: (ctx) => ({ id: ctx.principal }),
      },
    });
    const { installation } = installInteractions<typeof defs, { principal: string }>(compiled, {
      installationId: "fault-diag:v1",
      realizations: {
        deployRelease: {
          direct: realizeDirect(() => {
            throw new Error("secret-direct-failure");
          }, "rel:deploy:direct:v1"),
          request: realizeRequest(contributions, "rel:deploy:req:v1"),
        },
      },
    });
    installationRef = installation;

    const projection = projectInteractions(compiled, {
      deployRelease: { interaction: compiled.handles.deployRelease, modes: ["direct", "request"] },
    });

    // Zero observer and zero onFault configured — WeakMap still records diagnostics unconditionally!
    const bound = bindProjection(projection, installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound");
    const caller = bound.binding.connect();

    // 1. RawInvocationOutcome via binding.invoke + executeHandoff wire check
    const resolved = bound.binding.resolve("release.deploy")!;
    const rawOutcome = await bound.binding.invoke(
      { interaction: resolved, mode: "request", input: { env: "prod", version: "2.0.0" } },
      { principal: "alice" },
    );
    expect(rawOutcome.certainty).toBe("not-started");
    expect(rawOutcome.result).toEqual({ kind: "fault", cause: "request-failed" });
    expect(Object.getOwnPropertySymbols(rawOutcome)).toEqual([]);
    expect(Reflect.ownKeys(rawOutcome)).not.toContain("cause");

    const rawDiag = getHostFaultDiagnostic(rawOutcome);
    expect(rawDiag).toBeDefined();
    expect(rawDiag).toMatchObject({
      interactionId: "release.deploy",
      mode: "request",
      cause: "request-failed",
      certainty: "not-started",
    });
    expect(String((rawDiag!.error as Error).message)).toContain("secret-host-db-connection-string");

    // Wire-cloned / JSON-serialized copies MUST NOT carry diagnostics
    expect(getHostFaultDiagnostic(JSON.parse(JSON.stringify(rawOutcome)))).toBeUndefined();
    expect(getHostFaultDiagnostic(structuredClone(rawOutcome))).toBeUndefined();

    // executeHandoff preserves exact `not-started / request-failed` certainty and leaks zero diagnostics
    const handoffInvocation = await createHandoffInvocation(
      bound.binding.manifest,
      "release.deploy",
      "request",
      { env: "prod", version: "2.0.0" } as unknown as JsonValue,
    );
    const wireOutcome = await executeHandoff(bound.binding, handoffInvocation, { principal: "alice" });
    expect(wireOutcome.certainty).toBe("not-started");
    expect(wireOutcome.result).toEqual({ kind: "fault", cause: "request-failed" });
    expect(JSON.stringify(wireOutcome)).not.toContain("secret-host-db-connection-string");
    expect(getHostFaultDiagnostic(wireOutcome)).toBeUndefined();

    // 2. RequestOutcome via caller.tryRequest + unwrapOutcome
    const tryReqOut = await caller.tryRequest.deployRelease(
      { env: "prod", version: "2.0.0" },
      { principal: "alice" },
    );
    expect(tryReqOut).toMatchObject({ kind: "fault", cause: "request-failed", certainty: "not-started" });
    expect(getHostFaultDiagnostic(tryReqOut)).toMatchObject({
      interactionId: "release.deploy",
      mode: "request",
      cause: "request-failed",
    });
    let unwrappedFault: unknown;
    try {
      unwrapOutcome(tryReqOut);
    } catch (err) {
      unwrappedFault = err;
    }
    expect(unwrappedFault).toBeInstanceOf(InteractionFault);
    expect(getHostFaultDiagnostic(unwrappedFault)).toMatchObject({
      interactionId: "release.deploy",
      mode: "request",
    });

    // 3. DirectOutcome + thrown InteractionFault via caller.try / caller.direct
    const tryDirectOut = await caller.try.deployRelease(
      { env: "prod", version: "2.0.0" },
      { principal: "alice" },
    );
    expect(tryDirectOut).toMatchObject({ kind: "fault", cause: "realization-failed", certainty: "unknown" });
    expect((getHostFaultDiagnostic(tryDirectOut)?.error as Error)?.message).toBe("secret-direct-failure");

    let thrownDirectFault: unknown;
    try {
      await caller.direct.deployRelease({ env: "prod", version: "2.0.0" }, { principal: "alice" });
    } catch (err) {
      thrownDirectFault = err;
    }
    expect(thrownDirectFault).toBeInstanceOf(InteractionFault);
    expect((getHostFaultDiagnostic(thrownDirectFault)?.error as Error)?.message).toBe("secret-direct-failure");
  });

  it("invokes onFault shorthand on bindProjection, restrictBinding, and createModuleHost without altering execution truth", async () => {
    const defs = { fail: defineInteraction({ id: "ops.fail", output: b.string() }) };
    const compiled = compileInteractions(defs);
    const { installation } = installInteractions<typeof defs, { user: string }>(compiled, {
      installationId: "on-fault:v1",
      realizations: {
        fail: realizeDirect(() => {
          throw new Error("handler boom");
        }, "rel:fail:v1"),
      },
    });
    const projection = projectInteractions(compiled, { fail: "direct" });

    const seen: HostFaultEvent<{ user: string }>[] = [];
    const bound = bindProjection(projection, installation, {
      admit: admitAll,
      onFault(event) {
        seen.push(event);
        throw new Error("listener boom must not break invocation");
      },
    });
    if (bound.status !== "bound") throw new Error("expected bound");

    const restricted = restrictBinding(bound.binding, { projection, admit: admitAll });
    if (restricted.status !== "bound") throw new Error("expected restricted");

    const out = await restricted.binding.connect().try.fail({ user: "bob" });
    expect(out).toMatchObject({ kind: "fault", cause: "realization-failed", certainty: "unknown" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      interactionId: "ops.fail",
      mode: "direct",
      cause: "realization-failed",
      certainty: "unknown",
      realizationId: "rel:fail:v1",
      context: { user: "bob" },
    });
    expect((seen[0]!.error as Error).message).toBe("handler boom");

    // createModuleHost onFault shorthand
    const mod = defineModule(defs);
    const modSeen: HostFaultEvent<{ user: string }>[] = [];
    const modHost = createModuleHost({
      installationId: "on-fault-mod:v1",
      realizationVersion: "v1",
      onFault: (event) => {
        modSeen.push(event);
      },
      modules: {
        ops: mod.install<{ user: string }>({
          handlers: {
            fail: () => {
              throw new Error("module handler boom");
            },
          },
        }),
      },
      callers: {
        agent: {
          select: { ops: mod.select({ direct: ["fail"] }) },
          admit: () => true,
        },
      },
    });
    const impls = implementInteractions(defs, {
      fail: () => "ok",
    });
    expect(Reflect.getOwnPropertyDescriptor(impls, DIAGNOSTIC_PROVENANCE_SYMBOL)?.value).toMatchObject({
      instanceId: LOCAL_INSTANCE_ID,
      kind: "InteractionImplementations",
    });

    const modOut = await modHost.connect("agent", { user: "carol" }).ops.direct.fail();
    expect(modOut).toMatchObject({ kind: "fault", cause: "realization-failed", certainty: "unknown" });
    expect(modSeen).toHaveLength(1);
    expect(modSeen[0]).toMatchObject({
      interactionId: "ops.fail",
      mode: "direct",
      cause: "realization-failed",
      context: { user: "carol" },
    });
    expect((modSeen[0]!.error as Error).message).toBe("module handler boom");
    expect((getHostFaultDiagnostic(modOut)?.error as Error | undefined)?.message).toBe("module handler boom");
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  admitAll,
  bindProjection,
  compileInteractions,
  defineInteraction,
  implementInteractions,
  installInteractions,
  InteractionFault,
  projectInteractions,
  rebindProjection,
  restrictBinding,
  type RequestInvocationMeta,
} from "@foxworth/boundary";
import {
  createCheckedHandoff,
  createHandoffInvocation,
  executeHandoff,
  HandoffError,
  statusForRemoteResult,
  validateHandoffInvocation,
  validateHandoffOutcome,
  validateHandoffResponse,
  type HandoffOutcome,
} from "@foxworth/boundary/handoff";
import { createProtocolHandler, openapi, route } from "@foxworth/boundary/http";
import { canonicalJson, isInvocationFaultLegal, portableSchema, type JsonValue } from "@foxworth/boundary/program";
import { createControlRequestContributions } from "../../packages/core/host/control";

const idempotencyConforming = JSON.parse(
  readFileSync(new URL("../conformance/v1/control-idempotency-preconditions.json", import.meta.url), "utf8"),
) as {
  idempotencyKeyValidation: {
    cases: Array<{
      name: string;
      value?: string;
      repeat?: { char: string; count: number };
      valid: boolean;
    }>;
  };
};

const handoffRejectionVectors = JSON.parse(
  readFileSync(new URL("../conformance/v1/handoff-rejection.json", import.meta.url), "utf8"),
) as {
  requestOutcomeConflictMappings: Array<{
    controlErrorCode: string;
    outcomeResultKind: "fault";
    outcomeCause: "idempotency-conflict" | "idempotency-fenced" | "precondition-failed";
    certainty: "not-started";
    httpStatus: number;
  }>;
};

const Input = portableSchema<{ readonly value: string }>({
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
  additionalProperties: false,
});
const Output = portableSchema<string>({ type: "string" });

type HostContext = {
  readonly rootId: string;
  readonly childTag?: string;
};

function createFixture(options?: {
  readonly onRequest?: (args: {
    input: { readonly value: string };
    context: HostContext;
    requestMeta?: RequestInvocationMeta;
    argCount: number;
  }) => JsonValue;
}) {
  const interactions = {
    ping: defineInteraction({
      id: "waist.ping",
      input: Input,
      output: Output,
      reads: ["items"],
    }),
    submit: defineInteraction({
      id: "waist.submit",
      input: Input,
      output: Output,
      changes: ["items"],
    }),
  } as const;
  const compiled = compileInteractions(interactions);
  const directDispatches: Array<{ input: unknown; context: HostContext }> = [];
  const requestDispatches: Array<{
    input: unknown;
    context: HostContext;
    requestMeta?: RequestInvocationMeta;
    argCount: number;
  }> = [];

  const { installation, controller: installationController } = installInteractions<typeof interactions, HostContext>(
    compiled,
    {
      installationId: "waist:installation",
      implementations: implementInteractions<typeof interactions, HostContext>(interactions, {
        ping(input, context) {
          directDispatches.push({ input, context });
          return input.value;
        },
        submit(input, context) {
          directDispatches.push({ input, context });
          return input.value;
        },
      }),
      requests: createControlRequestContributions<typeof interactions, HostContext>(compiled, {
        submit: {
          interaction: compiled.handles.submit,
          controlDigest: compiled.handles.submit.contractDigest,
          previewSchema: Output,
          request(input, context, _policy, requestMeta) {
            const argCount = arguments.length;
            requestDispatches.push({ input, context, requestMeta, argCount });
            if (options?.onRequest) {
              return options.onRequest({ input, context, requestMeta, argCount });
            }
            return `${input.value}:${requestMeta?.idempotencyKey ?? "none"}`;
          },
        },
      }),
      realizationIds: {
        ping: { direct: "waist:ping:direct" },
        submit: { direct: "waist:submit:direct", request: "waist:submit:request" },
      },
    },
  );
  const projection = projectInteractions(compiled, {
    ping: { interaction: compiled.handles.ping, modes: ["direct"] },
    submit: { interaction: compiled.handles.submit, modes: ["direct", "request"] },
  });
  return {
    compiled,
    projection,
    installation,
    installationController,
    directDispatches,
    requestDispatches,
  };
}

describe("Host stateless isRevoked(context) seam", () => {
  it("fences pre-admit without running admission or realization, while leaving active contexts live", async () => {
    const f = createFixture();
    const revokedRoots = new Set(["root-revoked"]);
    let admitCalls = 0;
    const bound = bindProjection(f.projection, f.installation, {
      admit: () => {
        admitCalls += 1;
        return { decision: "allow" };
      },
      isRevoked: (ctx) => revokedRoots.has(ctx.rootId),
    });
    if (bound.status !== "bound") throw new Error("expected bound");

    const caller = bound.binding.connect();
    await expect(
      caller.call(f.projection.handles.ping, { value: "ok" }, { rootId: "root-active" }),
    ).resolves.toBe("ok");
    await expect(
      caller.request(f.projection.handles.submit, { value: "req" }, { rootId: "root-active" }),
    ).resolves.toBe("req:none");
    expect(admitCalls).toBe(2);

    await expect(
      caller.call(f.projection.handles.ping, { value: "blocked" }, { rootId: "root-revoked" }),
    ).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });
    await expect(
      caller.request(f.projection.handles.submit, { value: "blocked" }, { rootId: "root-revoked" }),
    ).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });

    const inv = await createHandoffInvocation(bound.binding.manifest, "waist.ping", "direct", { value: "wire" });
    const wireOutcome = await executeHandoff(bound.binding, inv, { rootId: "root-revoked" });
    expect(wireOutcome.certainty).toBe("not-started");
    expect(wireOutcome.result).toEqual({ kind: "fault", cause: "revoked" });

    expect(admitCalls).toBe(2);
    expect(f.directDispatches).toHaveLength(1);
    expect(f.requestDispatches).toHaveLength(1);
  });

  it("rechecks isRevoked(context) after awaited parent admit()", async () => {
    const f = createFixture();
    const revokedRoots = new Set<string>();
    let resume!: () => void;
    let entered!: () => void;
    const gateEntered = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });

    const bound = bindProjection(f.projection, f.installation, {
      admit: async () => {
        entered();
        await gate;
        return { decision: "allow" };
      },
      isRevoked: (ctx) => revokedRoots.has(ctx.rootId),
    });
    if (bound.status !== "bound") throw new Error("expected bound");

    const pending = bound.binding.connect().call(
      f.projection.handles.ping,
      { value: "race" },
      { rootId: "root-race" },
    );
    await gateEntered;
    revokedRoots.add("root-race");
    resume();

    await expect(pending).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });
    expect(f.directDispatches).toHaveLength(0);
  });

  it("composes isRevoked(context) oldest-parent-to-child and fences inter-stage and child admit() races", async () => {
    const f = createFixture();
    const parentRevoked = new Set<string>();
    const childRevoked = new Set<string>();
    const callOrder: string[] = [];

    let resumeParent!: () => void;
    let enteredParent!: () => void;
    const parentEntered = new Promise<void>((resolve) => { enteredParent = resolve; });
    const parentGate = new Promise<void>((resolve) => { resumeParent = resolve; });

    let childAdmitCalls = 0;
    const parent = bindProjection(f.projection, f.installation, {
      admit: async () => {
        enteredParent();
        await parentGate;
        return { decision: "allow" };
      },
      isRevoked: (ctx) => {
        callOrder.push("parent");
        return parentRevoked.has(ctx.rootId);
      },
    });
    if (parent.status !== "bound") throw new Error("expected parent bound");

    const child = restrictBinding(parent.binding, {
      projection: f.projection,
      admit: () => {
        childAdmitCalls += 1;
        return { decision: "allow" };
      },
      isRevoked: (ctx) => {
        callOrder.push("child");
        return ctx.childTag !== undefined && childRevoked.has(ctx.childTag);
      },
    });
    if (child.status !== "bound") throw new Error("expected child bound");
    expect(child.binding.manifest.bindingDigest).toBe(parent.binding.manifest.bindingDigest);

    // 1. Revoke parent during parent admit -> inter-stage fence aborts before child admit runs.
    const pendingInterStage = child.binding.connect().call(
      f.projection.handles.ping,
      { value: "inter-stage" },
      { rootId: "root-inter", childTag: "tag-1" },
    );
    await parentEntered;
    parentRevoked.add("root-inter");
    resumeParent();
    await expect(pendingInterStage).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });
    expect(childAdmitCalls).toBe(0);
    expect(f.directDispatches).toHaveLength(0);

    // 2. Verify oldest-parent-to-child short-circuiting pre-admit: parent revoked -> child predicate skipped.
    callOrder.length = 0;
    parentRevoked.add("root-shortcircuit");
    await expect(
      child.binding.connect().call(
        f.projection.handles.ping,
        { value: "short" },
        { rootId: "root-shortcircuit", childTag: "tag-1" },
      ),
    ).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });
    expect(callOrder).toEqual(["parent"]);

    // 3. Parent active, child revoked during child's awaited admit() -> post-admit fence catches it.
    let resumeChild!: () => void;
    let enteredChild!: () => void;
    const childEntered = new Promise<void>((resolve) => { enteredChild = resolve; });
    const childGate = new Promise<void>((resolve) => { resumeChild = resolve; });
    const fastParent = bindProjection(f.projection, f.installation, {
      admit: admitAll,
      isRevoked: (ctx) => parentRevoked.has(ctx.rootId),
    });
    if (fastParent.status !== "bound") throw new Error("expected fastParent bound");
    const slowChild = restrictBinding(fastParent.binding, {
      projection: f.projection,
      admit: async () => {
        enteredChild();
        await childGate;
        return { decision: "allow" };
      },
      isRevoked: (ctx) => ctx.childTag !== undefined && childRevoked.has(ctx.childTag),
    });
    if (slowChild.status !== "bound") throw new Error("expected slowChild bound");

    const pendingChild = slowChild.binding.connect().call(
      f.projection.handles.ping,
      { value: "child-race" },
      { rootId: "root-live", childTag: "tag-race" },
    );
    await childEntered;
    childRevoked.add("tag-race");
    resumeChild();
    await expect(pendingChild).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });
    expect(f.directDispatches).toHaveLength(0);

    // Parent remains unaffected by child-only revocation.
    await expect(
      fastParent.binding.connect().call(
        f.projection.handles.ping,
        { value: "parent-ok" },
        { rootId: "root-live", childTag: "tag-race" },
      ),
    ).resolves.toBe("parent-ok");
    expect(f.directDispatches).toHaveLength(1);
  });

  it("rechecks isRevoked(context) synchronously inside coordinator proceed() microtask", async () => {
    const f = createFixture();
    const revokedRoots = new Set<string>();

    const bound = bindProjection(f.projection, f.installation, {
      admit: admitAll,
      isRevoked: (ctx) => revokedRoots.has(ctx.rootId),
      coordinate: async (invocation, proceed) => {
        const promise = proceed();
        // Mutate revocation state synchronously right after queueing proceed() microtask.
        revokedRoots.add(invocation.context.rootId);
        return await promise;
      },
    });
    if (bound.status !== "bound") throw new Error("expected bound");

    await expect(
      bound.binding.connect().call(f.projection.handles.ping, { value: "microtask" }, { rootId: "root-micro" }),
    ).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });
    expect(f.directDispatches).toHaveLength(0);
  });

  it("fails closed as revoked when isRevoked(context) throws", async () => {
    const f = createFixture();
    const bound = bindProjection(f.projection, f.installation, {
      admit: admitAll,
      isRevoked: () => {
        throw new Error("revocation store unavailable");
      },
    });
    if (bound.status !== "bound") throw new Error("expected bound");

    await expect(
      bound.binding.connect().call(f.projection.handles.ping, { value: "fail-closed" }, { rootId: "any" }),
    ).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });
    expect(f.directDispatches).toHaveLength(0);
  });

  it("forwards isRevoked through rebindProjection and validates predicate type", async () => {
    const f = createFixture();
    const f2 = createFixture();
    expect(() =>
      bindProjection(f.projection, f.installation, {
        admit: admitAll,
        isRevoked: "not-a-function" as never,
      }),
    ).toThrow(TypeError);

    const bound = bindProjection(f.projection, f.installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound");
    const rebound = rebindProjection({
      projection: f.projection,
      previousBinding: bound.binding,
      previousController: bound.controller,
      nextInstallation: f2.installation,
      admit: admitAll,
      isRevoked: (ctx) => ctx.rootId === "revoked-after-rebind",
    });
    if (rebound.status !== "rebound") throw new Error("expected rebound");
    await expect(
      rebound.binding.connect().call(f.projection.handles.ping, { value: "no" }, { rootId: "revoked-after-rebind" }),
    ).rejects.toMatchObject({ cause: "revoked", certainty: "not-started" });
    expect(f2.directDispatches).toHaveLength(0);
  });
});

describe("Optional Handoff requestMeta & Host request contribution threading", () => {
  it("omits requestMeta when absent so v1 invocations stay byte-identical", async () => {
    const f = createFixture();
    const bound = bindProjection(f.projection, f.installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound");

    const inv = await createHandoffInvocation(bound.binding.manifest, "waist.submit", "request", { value: "a" });
    expect(Object.hasOwn(inv, "requestMeta")).toBe(false);
    const baseline = {
      version: 1,
      bindingDigest: inv.bindingDigest,
      installationId: inv.installationId,
      interactionId: inv.interactionId,
      expectedContractDigest: inv.expectedContractDigest,
      actualContractDigest: inv.actualContractDigest,
      mode: inv.mode,
      realizationId: inv.realizationId,
      input: inv.input,
    } as const;
    expect(canonicalJson(inv as unknown as JsonValue)).toBe(canonicalJson(baseline as unknown as JsonValue));

    const outcome = await executeHandoff(bound.binding, inv, { rootId: "alice" });
    expect(outcome.certainty).toBe("not-started");
    expect(outcome.result).toEqual({ kind: "proposed", proposal: "a:none" });
    expect(f.requestDispatches[0]?.argCount).toBe(3);
    expect(f.requestDispatches[0]?.requestMeta).toBeUndefined();
  });

  it("threads requestMeta through executeHandoff and caller request APIs, snapshotting preconditions", async () => {
    const f = createFixture();
    let mutateDuringAdmit = false;
    const preconditionPayload = { expectedRevision: 7 };
    const bound = bindProjection(f.projection, f.installation, {
      admit: async () => {
        if (mutateDuringAdmit) {
          preconditionPayload.expectedRevision = 999;
        }
        return { decision: "allow" };
      },
    });
    if (bound.status !== "bound") throw new Error("expected bound");

    const handoff = await createCheckedHandoff<HostContext>(bound.binding);
    const inv = await createHandoffInvocation(
      bound.binding.manifest,
      "waist.submit",
      "request",
      { value: "wire" },
      undefined,
      { requestMeta: { idempotencyKey: "cmd-wire-1", preconditions: { expectedRevision: 3 } } },
    );
    expect(inv.requestMeta).toEqual({ idempotencyKey: "cmd-wire-1", preconditions: { expectedRevision: 3 } });
    const wireOutcome = await handoff.invoke(inv, { rootId: "alice" });
    expect(wireOutcome.result).toEqual({ kind: "proposed", proposal: "wire:cmd-wire-1" });
    expect(f.requestDispatches[0]?.argCount).toBe(4);
    expect(f.requestDispatches[0]?.requestMeta).toEqual({
      idempotencyKey: "cmd-wire-1",
      preconditions: { expectedRevision: 3 },
    });

    const caller = bound.binding.connect();
    mutateDuringAdmit = true;
    await expect(
      caller.request(
        f.projection.handles.submit,
        { value: "c1" },
        { rootId: "alice" },
        { requestMeta: { idempotencyKey: "cmd-caller-1", preconditions: preconditionPayload } },
      ),
    ).resolves.toBe("c1:cmd-caller-1");
    expect(f.requestDispatches[1]?.requestMeta).toEqual({
      idempotencyKey: "cmd-caller-1",
      preconditions: { expectedRevision: 7 },
    });

    mutateDuringAdmit = false;
    await expect(
      caller.requests.submit(
        { value: "c2" },
        { rootId: "alice" },
        { requestMeta: { idempotencyKey: "cmd-requests-2" } },
      ),
    ).resolves.toBe("c2:cmd-requests-2");
    await expect(
      caller.tryRequest.submit(
        { value: "c3" },
        { rootId: "alice" },
        { requestMeta: { idempotencyKey: "cmd-try-3" } },
      ),
    ).resolves.toEqual({ kind: "proposed", proposal: "c3:cmd-try-3", certainty: "not-started" });
  });

  it("supports void-context caller.request with requestMeta options", async () => {
    const interactions = {
      submit: defineInteraction({ id: "void.submit", input: Input, output: Output, changes: ["x"] }),
    } as const;
    const compiled = compileInteractions(interactions);
    let seenMeta: RequestInvocationMeta | undefined;
    const { installation } = installInteractions<typeof interactions, void>(compiled, {
      installationId: "void:inst",
      implementations: implementInteractions(interactions, { submit: (input) => input.value }),
      requests: createControlRequestContributions(compiled, {
        submit: {
          interaction: compiled.handles.submit,
          controlDigest: compiled.handles.submit.contractDigest,
          previewSchema: Output,
          request(input, _ctx, _policy, requestMeta) {
            seenMeta = requestMeta;
            return `${input.value}:${requestMeta?.idempotencyKey ?? "none"}`;
          },
        },
      }),
      realizationIds: { submit: { direct: "void:d", request: "void:r" } },
    });
    const projection = projectInteractions(compiled, { submit: { interaction: compiled.handles.submit, modes: ["request"] } });
    const bound = bindProjection(projection, installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound");
    const caller = bound.binding.connect();
    await expect(
      caller.request(projection.handles.submit, { value: "v" }, { requestMeta: { idempotencyKey: "void-key-1" } }),
    ).resolves.toBe("v:void-key-1");
    expect(seenMeta).toEqual({ idempotencyKey: "void-key-1" });
  });

  it("rejects requestMeta on direct mode, null preconditions, non-plain objects, unknown keys, and invalid idempotencyKeys", async () => {
    const f = createFixture();
    const bound = bindProjection(f.projection, f.installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound");
    const manifest = bound.binding.manifest;

    // 1. Supplied on mode === "direct"
    await expect(
      createHandoffInvocation(manifest, "waist.ping", "direct", { value: "x" }, undefined, {
        requestMeta: { idempotencyKey: "k-1" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INVOCATION", path: "invocation.requestMeta" });

    const directInv = await createHandoffInvocation(manifest, "waist.ping", "direct", { value: "x" });
    expect(() =>
      validateHandoffInvocation({ ...directInv, requestMeta: {} }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_INVOCATION", path: "invocation.requestMeta" }));
    await expect(
      executeHandoff(bound.binding, { ...directInv, requestMeta: { idempotencyKey: "k-1" } }, { rootId: "alice" }),
    ).rejects.toBeInstanceOf(HandoffError);

    // 2. Non-plain objects & unknown keys
    const reqInv = await createHandoffInvocation(manifest, "waist.submit", "request", { value: "x" });
    for (const badMeta of [null, [], "abc", 42]) {
      expect(() =>
        validateHandoffInvocation({ ...reqInv, requestMeta: badMeta }),
      ).toThrowError(expect.objectContaining({ code: "INVALID_INVOCATION", path: "invocation.requestMeta" }));
    }
    expect(() =>
      validateHandoffInvocation({ ...reqInv, requestMeta: { idempotencyKey: "ok", extra: 1 } }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_INVOCATION", path: "invocation.requestMeta.extra" }));

    // 3. preconditions === null rejected
    await expect(
      createHandoffInvocation(manifest, "waist.submit", "request", { value: "x" }, undefined, {
        requestMeta: { preconditions: null },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INVOCATION", path: "invocation.requestMeta.preconditions" });

    // 4. Conformance idempotencyKey validation vectors
    for (const c of idempotencyConforming.idempotencyKeyValidation.cases) {
      const key = c.repeat ? c.repeat.char.repeat(c.repeat.count) : c.value!;
      if (c.valid) {
        const created = await createHandoffInvocation(manifest, "waist.submit", "request", { value: "x" }, undefined, {
          requestMeta: { idempotencyKey: key },
        });
        expect(created.requestMeta?.idempotencyKey, c.name).toBe(key);
      } else {
        await expect(
          createHandoffInvocation(manifest, "waist.submit", "request", { value: "x" }, undefined, {
            requestMeta: { idempotencyKey: key },
          }),
          c.name,
        ).rejects.toMatchObject({ code: "INVALID_INVOCATION", path: "invocation.requestMeta.idempotencyKey" });
      }
    }

    // 5. Direct Host binding.invoke / caller also rejects invalid requestMeta with not-started
    const caller = bound.binding.connect();
    await expect(
      caller.tryRequest.submit({ value: "x" }, { rootId: "alice" }, { requestMeta: { preconditions: null } }),
    ).resolves.toMatchObject({ kind: "fault", cause: "invalid-invocation", certainty: "not-started" });
    expect(f.directDispatches).toHaveLength(0);
    expect(f.requestDispatches).toHaveLength(0);
  });
});

describe("Typed request-mode fault causes & HTTP 409 mapping", () => {
  it("enforces mode === 'request' && certainty === 'not-started' in isInvocationFaultLegal", () => {
    for (const cause of ["idempotency-conflict", "idempotency-fenced", "precondition-failed"] as const) {
      expect(isInvocationFaultLegal("request", cause, "not-started")).toBe(true);
      expect(isInvocationFaultLegal("request", cause, "completed")).toBe(false);
      expect(isInvocationFaultLegal("request", cause, "not-completed")).toBe(false);
      expect(isInvocationFaultLegal("request", cause, "unknown")).toBe(false);
      expect(isInvocationFaultLegal("direct", cause, "not-started")).toBe(false);
      expect(isInvocationFaultLegal("direct", cause, "unknown")).toBe(false);
    }
  });

  it("maps CONTROL_* error codes to typed not-started fault outcomes and HTTP 409 without Control imports in Host", async () => {
    let nextErrorCode = "CONTROL_IDEMPOTENCY_CONFLICT";
    const f = createFixture({
      onRequest() {
        const err = new Error("control rejection") as Error & { code: string };
        err.code = nextErrorCode;
        throw err;
      },
    });
    const bound = bindProjection(f.projection, f.installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound");

    const handler = createProtocolHandler({
      binding: bound.binding,
      context: () => ({ rootId: "alice" }),
      path: "/_boundary",
    });

    for (const mapping of handoffRejectionVectors.requestOutcomeConflictMappings) {
      nextErrorCode = mapping.controlErrorCode;

      // 1. executeHandoff & validateHandoffResponse
      const inv = await createHandoffInvocation(bound.binding.manifest, "waist.submit", "request", { value: "x" });
      const outcome = await executeHandoff(bound.binding, inv, { rootId: "alice" });
      expect(outcome.certainty).toBe(mapping.certainty);
      expect(outcome.result).toEqual({ kind: mapping.outcomeResultKind, cause: mapping.outcomeCause });
      await expect(validateHandoffResponse(bound.binding.manifest, inv, outcome)).resolves.toEqual(outcome);
      expect(statusForRemoteResult(outcome)).toBe(mapping.httpStatus);

      // 2. Native caller.request & caller.tryRequest preserve InteractionFault cause
      await expect(
        bound.binding.connect().request(f.projection.handles.submit, { value: "x" }, { rootId: "alice" }),
      ).rejects.toSatisfy((error: unknown) =>
        error instanceof InteractionFault &&
        error.cause === mapping.outcomeCause &&
        error.certainty === "not-started",
      );
      await expect(
        bound.binding.connect().tryRequest.submit({ value: "x" }, { rootId: "alice" }),
      ).resolves.toMatchObject({
        kind: "fault",
        cause: mapping.outcomeCause,
        certainty: "not-started",
      });

      // 3. Live HTTP protocol framing returns HTTP 409 with bare HandoffOutcome envelope
      const response = await handler(new Request("https://example.test/_boundary/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(inv),
      }));
      expect(response.status).toBe(409);
      const wireOutcome = validateHandoffOutcome(await response.json());
      expect(wireOutcome.certainty).toBe("not-started");
      expect(wireOutcome.result).toEqual({ kind: "fault", cause: mapping.outcomeCause });
    }

    // 4. Other request errors still collapse to request-failed (HTTP 500)
    nextErrorCode = "CONTROL_POLICY_DENIED";
    const fallbackInv = await createHandoffInvocation(bound.binding.manifest, "waist.submit", "request", { value: "x" });
    const fallbackOutcome: HandoffOutcome = await executeHandoff(bound.binding, fallbackInv, { rootId: "alice" });
    expect(fallbackOutcome.certainty).toBe("not-started");
    expect(fallbackOutcome.result).toEqual({ kind: "fault", cause: "request-failed" });
    expect(statusForRemoteResult(fallbackOutcome)).toBe(500);

    // 5. OpenAPI request route documents 409 causes
    const spec = await openapi({
      projection: f.projection,
      title: "Waist API",
      version: "1.0.0",
      routes: [
        route(f.projection.handles.ping, { method: "POST", path: "/ping", mode: "direct" }),
        route(f.projection.handles.submit, { method: "POST", path: "/submit", mode: "request" }),
      ],
    });
    const direct409 = (spec.paths as any)["/ping"].post.responses["409"].content["application/json"].schema;
    expect(direct409.oneOf.map((b: any) => b.properties.result.properties.cause.const)).toEqual(["revoked"]);
    const request409 = (spec.paths as any)["/submit"].post.responses["409"].content["application/json"].schema;
    expect(request409.oneOf.map((b: any) => b.properties.result.properties.cause.const)).toEqual([
      "revoked",
      "idempotency-conflict",
      "idempotency-fenced",
      "precondition-failed",
    ]);
  });
});

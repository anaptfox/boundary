import { expect, it } from "vitest";
import {
  bindProjection,
  compileInteractions,
  defineInteraction,
  directRealizationIds,
  implementInteractions,
  installInteractions,
  InteractionFault,
  projectAllDirect,
  restrictBinding,
  type InvocationObservationDetail,
  type NativeDispatchOutcome,
  type NativeDispatchRequest,
} from "../../packages/core/host/index";
import { portableSchema, validateInvocationObservation, type InvocationObservation } from "../../packages/core/program/index";

it("pins observer methods to their original receiver and isolates publication failure", async () => {
  const calls: InvocationObservation[] = [];
  const argCounts: number[] = [];
  class Observer {
    #sink = calls;
    #label = "host-session";
    correlate(context: { run: number }) { return { label: this.#label, run: context.run }; }
    publish(event: InvocationObservation, detail?: InvocationObservationDetail) {
      argCounts.push(detail === undefined ? 1 : 2);
      this.#sink.push(event);
      throw new Error("delivery failed after record");
    }
  }
  const observer = new Observer();
  const interactions = { read: defineInteraction({ id: "observer.read", output: portableSchema<string>({ type: "string" }) }) };
  const compiled = compileInteractions(interactions);
  const projection = projectAllDirect(compiled);
  const installed = installInteractions(compiled, {
    installationId: "observer:test", realizationIds: directRealizationIds(compiled, "v1"),
    implementations: implementInteractions<typeof interactions, { run: number }>(interactions, { read: () => "returned" }),
  });
  const bound = bindProjection(projection, installed.installation, { admit: () => ({ decision: "allow" }), observation: observer });
  if (bound.status !== "bound") throw new Error("missing binding");
  observer.publish = () => { throw new Error("replacement must not be used"); };
  await expect(bound.binding.connect().call(projection.handles.read, { run: 7 })).resolves.toBe("returned");
  expect(calls).toHaveLength(1);
  expect(argCounts).toEqual([1]);
  expect(calls[0]?.correlation).toEqual({ label: "host-session", run: 7 });
});

it("delivers host-local admission denial reasons to observer without leaking into portable outcomes or observations", async () => {
  type Context = Readonly<{ callId: string; allowRoot: boolean; allowChild: boolean; customCode?: string }>;
  const observed: Array<{ event: InvocationObservation; detail?: InvocationObservationDetail }> = [];
  const interactions = { read: defineInteraction({ id: "observer.denied", output: portableSchema<string>({ type: "string" }) }) };
  const compiled = compileInteractions(interactions);
  const projection = projectAllDirect(compiled);
  const installed = installInteractions(compiled, {
    installationId: "observer:denied", realizationIds: directRealizationIds(compiled, "v1"),
    implementations: implementInteractions<typeof interactions, Context>(interactions, { read: () => "ok" }),
  });
  const root = bindProjection(projection, installed.installation, {
    admit: ({ context }) =>
      context.allowRoot
        ? { decision: "allow" }
        : {
            decision: "deny",
            reason: "root policy: tenant quota reached",
            ...(context.customCode === undefined ? {} : { code: context.customCode }),
          },
    observation: {
      correlate: (context) => ({ callId: context.callId }),
      publish: (event, detail) => { observed.push({ event, detail }); },
    },
  });
  if (root.status !== "bound") throw new Error("root did not bind");
  const child = restrictBinding(root.binding, {
    projection,
    admit: ({ context }) =>
      context.allowChild
        ? { decision: "allow" }
        : { decision: "deny", reason: "child policy: session paused", code: "SESSION_PAUSED" },
  });
  if (child.status !== "bound") throw new Error("child did not bind");

  const resolvedRoot = root.binding.resolve("observer.denied")!;
  const resolvedChild = child.binding.resolve("observer.denied")!;

  // Default redaction: reason is host-local only, wire code defaults to CALL_NOT_ADMITTED.
  const redacted = await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: null },
    { callId: "c1", allowRoot: false, allowChild: true },
  );
  expect(redacted.certainty).toBe("not-started");
  expect(redacted.result).toEqual({ kind: "denied", code: "CALL_NOT_ADMITTED" });
  expect("reason" in redacted.result).toBe(false);

  // Explicit caller-safe code + whitespace fallback.
  const explicit = await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: null },
    { callId: "c2", allowRoot: false, allowChild: true, customCode: "QUOTA_EXCEEDED" },
  );
  expect(explicit.result).toEqual({ kind: "denied", code: "QUOTA_EXCEEDED" });

  const blankCode = await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: null },
    { callId: "c3", allowRoot: false, allowChild: true, customCode: "   " },
  );
  expect(blankCode.result).toEqual({ kind: "denied", code: "CALL_NOT_ADMITTED" });

  // Restricted child denial inherits observer and delivers child's reason & code.
  const childDenied = await child.binding.invoke(
    { interaction: resolvedChild, mode: "direct", input: null },
    { callId: "c4", allowRoot: true, allowChild: false },
  );
  expect(childDenied.result).toEqual({ kind: "denied", code: "SESSION_PAUSED" });

  expect(observed).toHaveLength(4);
  for (const entry of observed) {
    // Portable InvocationObservation v1 stays strictly unchanged and valid.
    expect(() => validateInvocationObservation(entry.event)).not.toThrow();
    expect("reason" in entry.event).toBe(false);
    expect("denial" in entry.event).toBe(false);
    expect(Object.isFrozen(entry.detail)).toBe(true);
    expect(Object.isFrozen(entry.detail?.denial)).toBe(true);
  }
  expect(observed.map((entry) => ({
    callId: (entry.event.correlation as { callId: string }).callId,
    denial: entry.detail?.denial,
  }))).toEqual([
    { callId: "c1", denial: { code: "CALL_NOT_ADMITTED", reason: "root policy: tenant quota reached" } },
    { callId: "c2", denial: { code: "QUOTA_EXCEEDED", reason: "root policy: tenant quota reached" } },
    { callId: "c3", denial: { code: "CALL_NOT_ADMITTED", reason: "root policy: tenant quota reached" } },
    { callId: "c4", denial: { code: "SESSION_PAUSED", reason: "child policy: session paused" } },
  ]);
});

it("delivers host-local fault and denial diagnostics from native dispatch without leaking to callers or v1 observations", async () => {
  class IsolateError extends Error {
    readonly code: "budget" | "closed";
    constructor(code: "budget" | "closed", message: string) {
      super(message);
      this.name = "IsolateError";
      this.code = code;
    }
  }
  type Context = Readonly<{ callId: string }>;
  const observed: Array<{ event: InvocationObservation; detail?: InvocationObservationDetail }> = [];
  const interactions = {
    run: defineInteraction({
      id: "observer.native.run",
      input: portableSchema<string>({ type: "string", minLength: 1 }),
      output: portableSchema<string>({ type: "string" }),
    }),
  } as const;
  const compiled = compileInteractions(interactions);
  const projection = projectAllDirect(compiled);

  const closedError = new IsolateError("closed", "isolate closed before start");
  const budgetError = new IsolateError("budget", "step budget exhausted");
  const rollbackDiag = Object.freeze({ code: "rollback", step: 4 });
  let cachedToken: NativeDispatchOutcome<typeof interactions.run> | undefined;

  let behavior: (
    request: NativeDispatchRequest<typeof interactions.run, object, Context>,
  ) => NativeDispatchOutcome<typeof interactions.run>;
  behavior = ({ outcomes }) => outcomes.returned("ok");

  const { installation } = installInteractions<typeof interactions, Context>(compiled, {
    installationId: "observer:native:faults",
    realizationIds: directRealizationIds(compiled, "v1"),
    bindings: [{
      interaction: compiled.handles.run,
      target: {},
      dispatch: (request) => behavior(request),
    }],
  });

  const root = bindProjection(projection, installation, {
    admit: () => ({ decision: "allow" }),
    observation: {
      correlate: (context) => ({ callId: context.callId }),
      publish: (event, detail) => { observed.push({ event, detail }); },
    },
  });
  if (root.status !== "bound") throw new Error("root did not bind");
  const child = restrictBinding(root.binding, {
    projection,
    admit: () => ({ decision: "allow" }),
  });
  if (child.status !== "bound") throw new Error("child did not bind");

  const resolvedRoot = root.binding.resolve("observer.native.run")!;

  // 1. Native notStarted(error)
  behavior = ({ outcomes }) => outcomes.notStarted(closedError);
  const notStarted = await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: "go" },
    { callId: "not-started" },
  );
  expect(notStarted.certainty).toBe("not-started");
  expect(notStarted.result).toEqual({ kind: "fault", cause: "realization-failed" });

  // 2. Native notCompleted(structured)
  behavior = ({ outcomes }) => outcomes.notCompleted(rollbackDiag);
  const notCompleted = await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: "go" },
    { callId: "not-completed" },
  );
  expect(notCompleted.certainty).toBe("not-completed");
  expect(notCompleted.result).toEqual({ kind: "fault", cause: "realization-failed" });

  // 3. Native unknown(error) through restricted child connect().call() -> sanitized InteractionFault
  behavior = ({ outcomes }) => {
    cachedToken = outcomes.unknown(budgetError);
    return cachedToken;
  };
  let caught: unknown;
  try {
    await child.binding.connect().call(projection.handles.run, "go", { callId: "unknown-budget" });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(InteractionFault);
  expect(caught).toMatchObject({
    certainty: "unknown",
    cause: "realization-failed",
    details: undefined,
  });

  // 4. Native unknown() with no diagnostic omits `diagnostic`
  behavior = ({ outcomes }) => outcomes.unknown();
  await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: "go" },
    { callId: "unknown-bare" },
  );

  // 5. Replayed native token from earlier call must NOT leak prior call's diagnostic
  behavior = () => cachedToken!;
  const replayed = await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: "go" },
    { callId: "replayed-token" },
  );
  expect(replayed.certainty).toBe("unknown");
  expect(replayed.result).toEqual({ kind: "fault", cause: "invalid-realization-outcome" });

  // 6. Native denied(code, reason) and denied(code)
  behavior = ({ outcomes }) => outcomes.denied("host.budget.denied", "tenant step cap reached");
  const deniedWithReason = await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: "go" },
    { callId: "native-denied-reason" },
  );
  expect(deniedWithReason.certainty).toBe("not-started");
  expect(deniedWithReason.result).toEqual({ kind: "denied", code: "host.budget.denied" });
  expect("reason" in deniedWithReason.result).toBe(false);

  behavior = ({ outcomes }) => outcomes.denied("host.policy.denied");
  await root.binding.invoke(
    { interaction: resolvedRoot, mode: "direct", input: "go" },
    { callId: "native-denied-bare" },
  );

  expect(observed).toHaveLength(7);
  for (const entry of observed) {
    expect(() => validateInvocationObservation(entry.event)).not.toThrow();
    expect("fault" in entry.event).toBe(false);
    expect("diagnostic" in entry.event).toBe(false);
    expect("reason" in entry.event).toBe(false);
    expect(Object.isFrozen(entry.detail)).toBe(true);
  }

  expect(observed[0]!.detail?.fault).toEqual({ cause: "realization-failed", diagnostic: closedError });
  expect(observed[0]!.detail?.fault?.diagnostic).toBe(closedError);
  expect(Object.isFrozen(observed[0]!.detail?.fault)).toBe(true);

  expect(observed[1]!.detail?.fault).toEqual({ cause: "realization-failed", diagnostic: rollbackDiag });
  expect(observed[1]!.detail?.fault?.diagnostic).toBe(rollbackDiag);

  expect(observed[2]!.event.certainty).toBe("unknown");
  expect(observed[2]!.detail?.fault).toEqual({ cause: "realization-failed", diagnostic: budgetError });
  expect(observed[2]!.detail?.fault?.diagnostic).toBe(budgetError);

  expect(observed[3]!.detail?.fault).toEqual({ cause: "realization-failed" });
  expect("diagnostic" in observed[3]!.detail!.fault!).toBe(false);

  expect(observed[4]!.detail?.fault).toEqual({ cause: "invalid-realization-outcome" });
  expect("diagnostic" in observed[4]!.detail!.fault!).toBe(false);

  expect(observed[5]!.detail?.denial).toEqual({
    code: "host.budget.denied",
    reason: "tenant step cap reached",
  });
  expect(observed[6]!.detail?.denial).toEqual({ code: "host.policy.denied" });
  expect("reason" in observed[6]!.detail!.denial!).toBe(false);
});

it("captures uncaught handler/admission/coordinator throws and isolates coordinator outcome replacement", async () => {
  type Context = Readonly<{ mode: "ok" | "throw-handler" | "throw-admit" | "bad-admit" | "bad-input" | "coord-pass" | "coord-replace" | "coord-throw" }>;
  const observed: Array<{ event: InvocationObservation; detail?: InvocationObservationDetail }> = [];
  const handlerError = new Error("handler crashed");
  const admitError = new Error("policy store offline");
  const coordError = new Error("coordinator crashed");

  const interactions = {
    work: defineInteraction({
      id: "observer.throws.work",
      input: portableSchema<string>({ type: "string", minLength: 1 }),
      output: portableSchema<string>({ type: "string" }),
    }),
  } as const;
  const compiled = compileInteractions(interactions);
  const projection = projectAllDirect(compiled);
  const installed = installInteractions(compiled, {
    installationId: "observer:throws:1",
    realizationIds: directRealizationIds(compiled, "v1"),
    implementations: implementInteractions<typeof interactions, Context>(interactions, {
      work(_input, context) {
        if (context.mode === "throw-handler" || context.mode === "coord-pass" || context.mode === "coord-replace") {
          throw handlerError;
        }
        return "done";
      },
    }),
  });

  const bound = bindProjection(projection, installed.installation, {
    admit({ context }) {
      if (context.mode === "throw-admit") throw admitError;
      if (context.mode === "bad-admit") return { decision: "bogus" } as never;
      return { decision: "allow" };
    },
    observation: {
      publish: (event, detail) => { observed.push({ event, detail }); },
    },
    async coordinate(request, proceed) {
      if (request.context.mode === "coord-throw") throw coordError;
      if (request.context.mode === "coord-replace") {
        await proceed();
        return {
          ...request.policy,
          certainty: "completed",
          result: { kind: "returned", value: "retained" },
        };
      }
      return await proceed();
    },
  });
  if (bound.status !== "bound") throw new Error("failed to bind");
  const resolved = bound.binding.resolve("observer.throws.work")!;

  // 1. Uncaught handler throw (through coordinator pass-through)
  const handlerFault = await bound.binding.invoke(
    { interaction: resolved, mode: "direct", input: "x" },
    { mode: "coord-pass" },
  );
  expect(handlerFault.certainty).toBe("unknown");
  expect(handlerFault.result).toEqual({ kind: "fault", cause: "realization-failed" });

  // 2. Coordinator replaces fault outcome with retained returned outcome -> no stale fault detail
  const replaced = await bound.binding.invoke(
    { interaction: resolved, mode: "direct", input: "x" },
    { mode: "coord-replace" },
  );
  expect(replaced.certainty).toBe("completed");
  expect(replaced.result).toEqual({ kind: "returned", value: "retained" });

  // 3. Coordinator throws -> fault diagnostic is coordError
  const coordFault = await bound.binding.invoke(
    { interaction: resolved, mode: "direct", input: "x" },
    { mode: "coord-throw" },
  );
  expect(coordFault.certainty).toBe("unknown");
  expect(coordFault.result).toEqual({ kind: "fault", cause: "realization-failed" });

  // 4. Admission throws vs invalid admission decision
  await bound.binding.invoke(
    { interaction: resolved, mode: "direct", input: "x" },
    { mode: "throw-admit" },
  );
  await bound.binding.invoke(
    { interaction: resolved, mode: "direct", input: "x" },
    { mode: "bad-admit" },
  );

  // 5. Invalid input + revoked faults carry cause without diagnostic
  await bound.binding.invoke(
    { interaction: resolved, mode: "direct", input: "" },
    { mode: "ok" },
  );
  bound.controller.revoke();
  await bound.binding.invoke(
    { interaction: resolved, mode: "direct", input: "x" },
    { mode: "ok" },
  );

  expect(observed).toHaveLength(7);
  expect(observed[0]!.detail?.fault).toEqual({ cause: "realization-failed", diagnostic: handlerError });
  expect(observed[0]!.detail?.fault?.diagnostic).toBe(handlerError);

  expect(observed[1]!.detail).toBeUndefined();

  expect(observed[2]!.detail?.fault).toEqual({ cause: "realization-failed", diagnostic: coordError });
  expect(observed[2]!.detail?.fault?.diagnostic).toBe(coordError);

  expect(observed[3]!.detail?.fault).toEqual({ cause: "admission-failed", diagnostic: admitError });
  expect(observed[3]!.detail?.fault?.diagnostic).toBe(admitError);

  expect(observed[4]!.detail?.fault).toEqual({ cause: "admission-failed" });
  expect("diagnostic" in observed[4]!.detail!.fault!).toBe(false);

  expect(observed[5]!.detail?.fault).toEqual({ cause: "invalid-input" });
  expect("diagnostic" in observed[5]!.detail!.fault!).toBe(false);

  expect(observed[6]!.detail?.fault).toEqual({ cause: "revoked" });
  expect("diagnostic" in observed[6]!.detail!.fault!).toBe(false);
});

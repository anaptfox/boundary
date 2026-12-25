import { describe, expect, it } from "vitest";
import {
  b,
  createHost,
  declaredInteractionError,
  defineInteraction,
} from "@foxworth/boundary";
import { createCheckedHandoff, createHandoffInvocation } from "@foxworth/boundary/handoff";
import {
  canSafelyRetry,
  createHookRunner,
  createRequestId,
  envelopeFromDirectOutcome,
  envelopeFromHandoffOutcome,
  errorEnvelope,
  isPolicyDeny,
  shouldHaltTurn,
} from "../../../packages/harness/core/index";

const ping = defineInteraction({
  id: "test.ping",
  input: b.object({ value: b.string() }),
  output: b.object({ echoed: b.string() }),
  errors: {
    bad_value: b.object({ reason: b.string() }),
  },
  reads: ["state"],
  changes: [],
});

const crash = defineInteraction({
  id: "test.crash",
  output: b.object({ ok: b.boolean() }),
  reads: [],
  changes: ["state"],
});

describe("Boundary Harness envelopes & fail-open hooks", () => {
  it("maps Boundary tryCallers DirectOutcome without flattening errors or certainty", async () => {
    const host = createHost(
      { ping, crash },
      {
        installationId: "installation:harness:env",
        realizationVersion: "1",
        handlers: {
          ping: (input, ctx: { allowed: boolean }) => {
            if (!ctx.allowed) throw new Error("unreachable");
            if (input.value === "bad") {
              throw declaredInteractionError(ping, "bad_value", { reason: "disallowed value" });
            }
            return { echoed: input.value };
          },
          crash: () => {
            throw new Error("boom");
          },
        },
        callers: {
          agent: {
            direct: ["ping", "crash"],
            admit: (ctx: { allowed: boolean }) => ctx.allowed,
          },
        },
      },
    );

    const requestId = createRequestId("test");
    const okOutcome = await host.tryCallers.agent.ping({ value: "hi" }, { allowed: true });
    const okEnv = envelopeFromDirectOutcome(okOutcome, { requestId });
    expect(okEnv).toMatchObject({
      ok: true,
      requestId,
      delivery: "committed",
      value: { echoed: "hi" },
    });

    const declaredOutcome = await host.tryCallers.agent.ping({ value: "bad" }, { allowed: true });
    const declaredEnv = envelopeFromDirectOutcome(declaredOutcome);
    expect(declaredEnv.ok).toBe(false);
    if (!declaredEnv.ok) {
      expect(declaredEnv.delivery).toBe("not_completed");
      expect(declaredEnv.error.code).toBe("bad_value");
      expect(declaredEnv.error.disposition).toBe("declared_error");
      expect(declaredEnv.error.details).toEqual({ reason: "disallowed value" });
      expect(shouldHaltTurn(declaredEnv)).toBe(false);
    }

    const deniedOutcome = await host.tryCallers.agent.ping({ value: "hi" }, { allowed: false });
    const policyEnv = envelopeFromDirectOutcome(deniedOutcome);
    expect(isPolicyDeny(policyEnv)).toBe(true);
    expect(shouldHaltTurn(policyEnv)).toBe(false);
    expect(canSafelyRetry(policyEnv)).toBe(true);
    expect(policyEnv.delivery).toBe("not_started");

    const userRejectEnv = envelopeFromDirectOutcome(deniedOutcome, { deniedAs: "user_reject" });
    expect(isPolicyDeny(userRejectEnv)).toBe(false);
    expect(shouldHaltTurn(userRejectEnv)).toBe(true);
    expect(canSafelyRetry(userRejectEnv)).toBe(false);
    if (!userRejectEnv.ok) {
      expect(userRejectEnv.error.disposition).toBe("user_reject");
      expect(userRejectEnv.error.retry).toBe("never");
    }

    const crashOutcome = await host.tryCallers.agent.crash({ allowed: true });
    const crashEnv = envelopeFromDirectOutcome(crashOutcome);
    expect(crashEnv.ok).toBe(false);
    if (!crashEnv.ok) {
      expect(crashEnv.delivery).toBe("unknown");
      expect(crashEnv.error.code).toBe("REALIZATION_FAILED");
      expect(crashEnv.error.retry).toBe("never");
      expect(canSafelyRetry(crashEnv)).toBe(false);
    }
  });

  it("maps HandoffOutcome including user_reject codes and invalid-input issues", async () => {
    const host = createHost(
      { ping },
      {
        installationId: "installation:harness:handoff-env",
        realizationVersion: "1",
        handlers: { ping: (input) => ({ echoed: input.value }) },
        callers: {
          agent: { direct: ["ping"], admit: () => true },
        },
      },
    );
    const handoff = await createCheckedHandoff(host.bindings.agent);
    const badInv = await createHandoffInvocation(
      handoff.manifest,
      "test.ping",
      "direct",
      { value: 123 as unknown as string },
    );
    const outcome = await handoff.invoke(badInv, undefined);
    const env = envelopeFromHandoffOutcome(outcome);
    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.delivery).toBe("not_started");
      expect(env.error.code).toBe("INVALID_INPUT");
      expect(env.error.disposition).toBe("validation");
      expect(env.error.retry).toBe("after-correction");
      expect(canSafelyRetry(env)).toBe(true);
    }

    const cancelled = errorEnvelope({
      code: "CANCELLED",
      disposition: "cancelled",
      message: "User hit Ctrl+C",
    });
    expect(shouldHaltTurn(cancelled)).toBe(true);
    expect(cancelled.delivery).toBe("not_completed");
  });

  it("runs fail-open lifecycle hooks and emits visible warnings on errors or timeouts", async () => {
    const events: string[] = [];
    const runner = createHookRunner([
      {
        name: "good",
        onBefore: (ctx) => {
          events.push(`before:${ctx.operation}`);
        },
        onAfter: (ctx) => {
          events.push(`after:${ctx.operation}`);
        },
      },
      {
        name: "broken",
        onBefore: () => {
          throw new Error("hook exploded");
        },
      },
      {
        name: "slow",
        timeoutMs: 25,
        onAfter: async () => {
          await new Promise((resolve) => setTimeout(resolve, 200));
        },
      },
    ]);

    const beforeWarnings = await runner.runBefore({
      operation: "test.ping",
      requestId: "req_1",
    });
    expect(events).toEqual(["before:test.ping"]);
    expect(beforeWarnings).toHaveLength(1);
    expect(beforeWarnings[0]).toMatchObject({
      code: "HOOK_FAILED",
      hook: "broken.onBefore",
    });

    const afterWarnings = await runner.runAfter({
      operation: "test.ping",
      requestId: "req_1",
    });
    expect(events).toEqual(["before:test.ping", "after:test.ping"]);
    expect(afterWarnings).toHaveLength(1);
    expect(afterWarnings[0]).toMatchObject({
      code: "HOOK_TIMEOUT",
      hook: "slow.onAfter",
    });
  });

  it.each([
    ["idempotency-conflict", "IDEMPOTENCY_CONFLICT", "conflict", "after-correction"],
    ["idempotency-fenced", "IDEMPOTENCY_FENCED", "conflict", "never"],
    ["precondition-failed", "PRECONDITION_FAILED", "stale", "refresh"],
  ] as const)("maps the %s fault cause", (cause, code, disposition, retry) => {
    const envelope = envelopeFromDirectOutcome(
      { kind: "fault", cause, certainty: "not-started", message: "nope" },
      { requestId: "req_fault" },
    );
    expect(envelope).toMatchObject({
      ok: false,
      delivery: "not_started",
      error: { code, disposition, retry, haltTurn: false },
    });
  });
});

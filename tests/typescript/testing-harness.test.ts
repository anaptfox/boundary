import { describe, expect, it } from "vitest";
import { generateInvalidSamples, generateValidSamples, verifyDirectBinding, verifyObservedReadEquivalence, verifyControlCrashRecovery, TestClock, MemoryJournal } from "@foxworth/boundary/testing";
import type { JsonSchema, JsonValue } from "@foxworth/boundary/program";
import { admitAll, bindProjection, compileInteractions, defineInteraction, directRealizationIds, implementInteractions, installInteractions, projectAllDirect } from "@foxworth/boundary";
import { portableSchema } from "@foxworth/boundary/program";
import { verifyDirectHandlers } from "../../packages/core/testing/handler-verifier";

describe("testing harness primitives", () => {
  it("generates deterministic schema samples", () => {
    const schema = { type: "object", properties: { name: { type: "string", minLength: 2 } }, required: ["name"], additionalProperties: false } as unknown as JsonSchema;
    expect(generateValidSamples(schema)).toContainEqual({ name: "xx" });
    expect(generateInvalidSamples(schema)).toContainEqual({ name: "", __unexpected: true });
  });
  it("counts only valid samples against the limit, including nested array items", async () => {
    const text = { type: "string", minLength: 1 };
    expect(generateValidSamples(text, { maxSamples: 1 })).toEqual(["x"]);
    expect(generateValidSamples({ type: "array", minItems: 1, items: text }, { maxSamples: 1 })).toEqual([["x"]]);
    const schema = portableSchema<string>(text);
    const defs = {
      echo: defineInteraction({ id: "testing.echo", input: schema, output: schema }),
      other: defineInteraction({ id: "testing.other", output: schema }),
    };
    const compiled = compileInteractions(defs);
    const calls: string[] = [];
    const { installation } = installInteractions(compiled, {
      installationId: "testing-samples",
      implementations: implementInteractions<typeof defs, void>(defs, {
        echo(input) { calls.push(input); return input; },
        other() { calls.push("other"); return "other"; },
      }),
      realizationIds: directRealizationIds(compiled, "v1"),
    });
    const result = bindProjection(projectAllDirect(compiled), installation, { admit: admitAll });
    if (result.status !== "bound") throw new Error("Expected a bound projection");
    await expect(verifyDirectBinding(result.binding, undefined, { aliases: ["echo", "missing"] }))
      .rejects.toThrow("Unknown binding alias");
    expect(calls).toEqual([]);
    const report = await verifyDirectBinding(result.binding, undefined, { aliases: ["echo"], maxSamplesPerInteraction: 1 });
    expect(report).toMatchObject({ ok: true, checkedInteractions: 1, validCasesRun: 1, returned: 1 });
    expect(calls).toEqual(["x"]);
    const legacy = await verifyDirectHandlers({ compiled, installation, aliases: ["testing.echo"], maxSamplesPerInteraction: 1 });
    expect(legacy).toMatchObject({ ok: true, checkedInteractions: 1, validCasesRun: 1 });
  });
  it("detects a stale cached observed read", async () => {
    let value: JsonValue = 1;
    const report = await verifyObservedReadEquivalence({
      steps: [{ kind: "read", context: null }, { kind: "mutate", context: null }, { kind: "read", context: null }],
      runCached: async () => 1,
      runFresh: async () => value,
      mutate: async () => { value = 2; },
    });
    expect(report).toMatchObject({ ok: false, readsChecked: 2 });
  });
  it("accepts sound direct handlers and flags invalid outputs", async () => {
    const defs = { echo: defineInteraction({ id: "testing.echo", input: portableSchema<JsonValue>({ type: "number" }), output: portableSchema<JsonValue>({ type: "number" }), reads: [], changes: [] }) };
    const compiled = compileInteractions(defs);
    const makeInstallation = (implementation: (input: JsonValue) => JsonValue) => installInteractions(compiled, {
      installationId: "testing-harness", implementations: implementInteractions(defs, { echo: implementation }),
      realizationIds: directRealizationIds(compiled, "v1"),
    }).installation;
    const sound = await verifyDirectHandlers({ compiled, installation: makeInstallation((input) => input) });
    const broken = await verifyDirectHandlers({ compiled, installation: makeInstallation(() => "bad" as JsonValue) });
    expect(sound.ok).toBe(true);
    expect(broken.ok).toBe(false);
    expect(broken.failures.some((failure) => failure.phase === "valid")).toBe(true);
  });
  it("preserves context for zero-input and explicit null handlers and rejects malformed probes before dispatch", async () => {
    const context = { actor: "agent" };
    const output = portableSchema<string>({ type: "string" });
    const defs = {
      status: defineInteraction({ id: "testing.status", output }),
      explicit: defineInteraction({ id: "testing.explicit", input: portableSchema<null>({ type: "null" }), output }),
    };
    const compiled = compileInteractions(defs);
    const calls: unknown[][] = [];
    const { installation } = installInteractions(compiled, {
      installationId: "testing-arity",
      implementations: implementInteractions<typeof defs, typeof context>(defs, {
        status(ctx) { calls.push([ctx]); return ctx.actor; },
        explicit(input, ctx) { calls.push([input, ctx]); return ctx.actor; },
      }),
      realizationIds: directRealizationIds(compiled, "v1"),
    });
    const report = await verifyDirectHandlers({ compiled, installation, context });
    expect(report).toEqual({ ok: true, checkedInteractions: 2, validCasesRun: 2, invalidCasesRun: 4, failures: [] });
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual([context]);
    expect(calls).toContainEqual([null, context]);
  });
  it("reports deterministic crash recovery cases", async () => {
    const report = await verifyControlCrashRecovery({ journal: new MemoryJournal(), clock: new TestClock(), run: async (_point, crash) => {
      try { crash(); } catch { /* deterministic injected process boundary */ }
      return { reconcile: async () => undefined, sideEffects: () => 1, terminal: async () => true };
    } });
    expect(report.cases.map((x) => x.point)).toEqual(["after-attempt", "after-apply", "after-verify"]);
    expect(report.ok).toBe(true);
  });
});

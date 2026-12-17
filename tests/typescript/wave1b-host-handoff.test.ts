import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  b,
  bindProjection,
  compileInteractions,
  computeDeclaredEffectClass,
  createHost,
  declaredInteractionError,
  defineInteraction,
  directRealizationIds,
  implementInteractions,
  installInteractions,
  isConsequentialSeamFact,
  projectAllDirect,
  projectInteractions,
  projectSanitizedSchemaFailure,
  restrictBinding,
  toInvocationObservation,
  type AuditSink,
  type DeclaredEffectClass,
  type InvokedSeamFact,
  type SeamFact,
  type SeamMissFact,
  type SeamOutcome,
} from "@foxworth/boundary";
import {
  DEFAULT_HANDOFF_LIMITS,
  HandoffError,
  createCheckedHandoff,
  createHandoffInvocation,
  executeHandoff,
  guardRawWireBytes,
  guardUntrustedPayload,
  validateHandoffInvocation,
  validateHandoffLimits,
  validateHandoffOutcome,
  validateProjectionBindingManifest,
  type HandoffLimits,
} from "@foxworth/boundary/handoff";
import {
  portableSchema,
  validateInvocationObservation,
  type InvocationCertainty,
  type JsonSchema,
  type JsonValue,
} from "@foxworth/boundary/program";
import { createControlRequestContributions } from "../../packages/core/host/control";

function loadVector<T>(relativePath: string): T {
  return JSON.parse(
    readFileSync(new URL(relativePath, import.meta.url), "utf8"),
  ) as T;
}

function generatePayload(
  spec:
    | { kind: "nested-object"; depth: number }
    | { kind: "wide-object"; keys: number }
    | { kind: "wide-array"; length: number }
    | { kind: "matrix"; rows: number; cols: number },
): unknown {
  if (spec.kind === "nested-object") {
    let current: Record<string, unknown> = {};
    for (let i = 1; i < spec.depth; i += 1) {
      current = { n: current };
    }
    return current;
  }
  if (spec.kind === "wide-object") {
    const out: Record<string, number> = {};
    for (let i = 0; i < spec.keys; i += 1) out[`k${i}`] = i;
    return out;
  }
  if (spec.kind === "wide-array") {
    return Array.from({ length: spec.length }, (_, i) => i);
  }
  return Array.from({ length: spec.rows }, (_, r) =>
    Array.from({ length: spec.cols }, (_, c) => r * spec.cols + c),
  );
}

describe("Deliverable 1: Handoff structural bounds", () => {
  const vector = loadVector<{
    version: number;
    defaults: HandoffLimits;
    invalidLimits: Array<{ name: string; limits: Partial<HandoffLimits> }>;
    cases: Array<{
      name: string;
      limits: HandoffLimits;
      payload?: unknown;
      rawJson?: string;
      generate?: Parameters<typeof generatePayload>[0];
      accepted: boolean;
      code?: string;
    }>;
  }>("../conformance/v1/handoff-bounds.json");

  it("matches cross-language DEFAULT_HANDOFF_LIMITS exactly", () => {
    expect(DEFAULT_HANDOFF_LIMITS).toEqual(vector.defaults);
    expect(Object.isFrozen(DEFAULT_HANDOFF_LIMITS)).toBe(true);
    expect(validateHandoffLimits()).toBe(DEFAULT_HANDOFF_LIMITS);
  });

  it("rejects every invalidLimits vector case and non-safe-integer overrides", () => {
    for (const entry of vector.invalidLimits) {
      expect(() => validateHandoffLimits(entry.limits), entry.name).toThrow(HandoffError);
      try {
        validateHandoffLimits(entry.limits);
      } catch (error) {
        expect((error as HandoffError).code).toBe("INVALID_HANDOFF_LIMITS");
      }
    }
    expect(() => validateHandoffLimits({ maxJsonDepth: 1.5 })).toThrow(HandoffError);
    expect(() => validateHandoffLimits({ maxPayloadBytes: Number.NaN })).toThrow(HandoffError);
    expect(() => validateHandoffLimits({ maxTotalNodes: Number.POSITIVE_INFINITY })).toThrow(HandoffError);
    expect(() => validateHandoffLimits({ maxStringLength: Number.MAX_SAFE_INTEGER + 1 })).toThrow(HandoffError);
    expect(() => validateHandoffLimits({ unknownKey: 1 } as never)).toThrow(HandoffError);
  });

  it("satisfies 100% of tests/conformance/v1/handoff-bounds.json cases", () => {
    for (const testCase of vector.cases) {
      if (testCase.rawJson !== undefined) {
        if (testCase.accepted) {
          expect(() => guardRawWireBytes(testCase.rawJson!, testCase.limits), testCase.name).not.toThrow();
          const parsed = JSON.parse(testCase.rawJson!);
          expect(() => guardUntrustedPayload(parsed, testCase.limits), testCase.name).not.toThrow();
        } else {
          let thrown: unknown;
          try {
            guardRawWireBytes(testCase.rawJson!, testCase.limits);
            const parsed = JSON.parse(testCase.rawJson!);
            guardUntrustedPayload(parsed, testCase.limits);
          } catch (error) {
            thrown = error;
          }
          expect(thrown, testCase.name).toBeInstanceOf(HandoffError);
          expect((thrown as HandoffError).code, testCase.name).toBe(testCase.code);
        }
        continue;
      }

      const payload = testCase.generate !== undefined
        ? generatePayload(testCase.generate)
        : testCase.payload;

      if (testCase.accepted) {
        expect(() => guardUntrustedPayload(payload, testCase.limits), testCase.name).not.toThrow();
      } else {
        let thrown: unknown;
        try {
          guardUntrustedPayload(payload, testCase.limits);
        } catch (error) {
          thrown = error;
        }
        expect(thrown, testCase.name).toBeInstanceOf(HandoffError);
        expect((thrown as HandoffError).code, testCase.name).toBe(testCase.code);
      }
    }
  });

  it("guardRawWireBytes enforces both UTF-8 strings and Uint8Array buffers", () => {
    const emoji = '"😀😀😀😀"'; // 10 UTF-16 code units, 18 UTF-8 bytes
    expect(() => guardRawWireBytes(emoji, { maxPayloadBytes: 18 })).not.toThrow();
    expect(guardRawWireBytes(emoji, { maxPayloadBytes: 18 })).toBe(18);
    expect(() => guardRawWireBytes(emoji, { maxPayloadBytes: 17 })).toThrow(
      expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
    );
    const bytes = new TextEncoder().encode(emoji);
    expect(guardRawWireBytes(bytes, { maxPayloadBytes: 18 })).toBe(18);
    expect(() => guardRawWireBytes(bytes, { maxPayloadBytes: 17 })).toThrow(
      expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
    );
  });

  it("matches normalizeJson's exact rejection set while preserving __proto__ as own data", () => {
    // 1. Cycles
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => guardUntrustedPayload(cyclic)).toThrow(HandoffError);

    // 2. Shared non-cyclic DAG is allowed within node limits, rejected when exceeding node limits
    const leaf = { ok: true };
    expect(() => guardUntrustedPayload({ a: leaf, b: leaf })).not.toThrow();

    // 3. Sparse array hole
    const sparse: unknown[] = [1];
    sparse[2] = 3;
    expect(() => guardUntrustedPayload(sparse)).toThrow(HandoffError);

    // 4. Symbol values and symbol keys
    expect(() => guardUntrustedPayload(Symbol("x"))).toThrow(HandoffError);
    expect(() => guardUntrustedPayload({ [Symbol("k")]: 1 })).toThrow(HandoffError);

    // 5. Functions, undefined, BigInt, non-finite numbers
    expect(() => guardUntrustedPayload(() => 1)).toThrow(HandoffError);
    expect(() => guardUntrustedPayload(undefined)).toThrow(HandoffError);
    expect(() => guardUntrustedPayload(1n)).toThrow(HandoffError);
    expect(() => guardUntrustedPayload(Number.NaN)).toThrow(HandoffError);
    expect(() => guardUntrustedPayload(Number.POSITIVE_INFINITY)).toThrow(HandoffError);
    expect(() => guardUntrustedPayload(Number.NEGATIVE_INFINITY)).toThrow(HandoffError);

    // 6. Unpaired UTF-16 surrogates
    expect(() => guardUntrustedPayload("\ud800")).toThrow(HandoffError);

    // 7. Hostile getter (MUST NOT invoke getter!) and non-plain prototype
    let getterCalled = false;
    const hostile = {};
    Object.defineProperty(hostile, "trap", {
      enumerable: true,
      get() {
        getterCalled = true;
        return "leaked";
      },
    });
    expect(() => guardUntrustedPayload(hostile)).toThrow(HandoffError);
    expect(getterCalled).toBe(false);

    class Box { x = 1; }
    expect(() => guardUntrustedPayload(new Box())).toThrow(HandoffError);
    expect(() => guardUntrustedPayload(new Date())).toThrow(HandoffError);

    // 8. Non-enumerable property & array extra property
    const hidden = {};
    Object.defineProperty(hidden, "secret", { value: 1, enumerable: false });
    expect(() => guardUntrustedPayload(hidden)).toThrow(HandoffError);

    const weirdArray = [1, 2] as unknown as Record<string, unknown>;
    weirdArray.extra = true;
    expect(() => guardUntrustedPayload(weirdArray)).toThrow(HandoffError);

    // 9. __proto__ preserved as ordinary own data property
    const protoParsed = JSON.parse('{"__proto__":{"safe":true}}') as Record<string, unknown>;
    expect(() => guardUntrustedPayload(protoParsed)).not.toThrow();
    expect(Object.getOwnPropertyDescriptor(protoParsed, "__proto__")?.value).toEqual({ safe: true });
  });

  it("enforces configurable HandoffLimits across manifest, invocation, outcome, checked handoff, and executeHandoff", async () => {
    const AnyJson = portableSchema<JsonValue>({});
    const defs = {
      echo: defineInteraction({ id: "bounds.echo", input: AnyJson, output: AnyJson }),
    };
    const compiled = compileInteractions(defs);
    const installed = installInteractions(compiled, {
      installationId: "bounds:inst",
      realizationIds: directRealizationIds(compiled, "v1"),
      implementations: implementInteractions(defs, { echo: (value) => value }),
    });
    const projection = projectAllDirect(compiled);
    const bound = bindProjection(projection, installed.installation, { admit: () => ({ decision: "allow" }) });
    if (bound.status !== "bound") throw new Error("did not bind");

    // Manifest bounds enforcement
    expect(() =>
      validateProjectionBindingManifest(bound.binding.manifest, { maxPayloadBytes: 32 }),
    ).toThrow(expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }));

    // Deep stack-safe rejection on validateHandoffInvocation (depth 5,000, zero stack overflow!)
    const deep5000 = generatePayload({ kind: "nested-object", depth: 5000 });
    const baseInv = await createHandoffInvocation(bound.binding.manifest, "bounds.echo", "direct", "ok");
    expect(() =>
      validateHandoffInvocation({ ...baseInv, input: deep5000 }),
    ).toThrow(expect.objectContaining({ code: "PAYLOAD_TOO_DEEP" }));

    // Custom tight limits on validateHandoffInvocation, validateHandoffOutcome, executeHandoff, createCheckedHandoff
    const deep5 = generatePayload({ kind: "nested-object", depth: 5 }) as JsonValue;
    const invDeep5 = await createHandoffInvocation(bound.binding.manifest, "bounds.echo", "direct", deep5);
    expect(() =>
      validateHandoffInvocation(invDeep5, { maxJsonDepth: 4 }),
    ).toThrow(expect.objectContaining({ code: "PAYLOAD_TOO_DEEP" }));

    await expect(
      executeHandoff(bound.binding, invDeep5, undefined, { limits: { maxJsonDepth: 4 } }),
    ).rejects.toMatchObject({ code: "PAYLOAD_TOO_DEEP" });

    const checked = await createCheckedHandoff(bound.binding, { limits: { maxStringLength: 100 } });
    const longInput = await createHandoffInvocation(
      bound.binding.manifest,
      "bounds.echo",
      "direct",
      "x".repeat(120),
    );
    await expect(checked.invoke(longInput, undefined)).rejects.toMatchObject({
      code: "PAYLOAD_STRING_TOO_LONG",
    });

    const outcome = await executeHandoff(bound.binding, baseInv, undefined);
    expect(() =>
      validateHandoffOutcome(
        { ...outcome, result: { kind: "returned", value: "y".repeat(20) } },
        { maxStringLength: 10 },
      ),
    ).toThrow(expect.objectContaining({ code: "PAYLOAD_STRING_TOO_LONG" }));
  });
});

describe("Deliverable 2: SeamFact, DeclaredEffectClass, conversion, and schema-path sanitization", () => {
  const seamVector = loadVector<{
    declaredEffectClassCases: Array<{
      mode: "direct" | "request";
      changes: string[];
      expected: DeclaredEffectClass;
    }>;
    consequentialPredicateCases: Array<{
      declaredEffectClass: DeclaredEffectClass;
      outcomeKind: SeamOutcome["kind"];
      consequential: boolean;
    }>;
    observationConversion: {
      strippedFields: string[];
      rejectSeamMiss: boolean;
      invokedOutcomes: Array<{
        mode: "direct" | "request";
        outcomeKind: SeamOutcome["kind"];
        certainty: InvocationCertainty;
        valid: boolean;
      }>;
    };
  }>("../conformance/v1/seam-fact.json");

  const pathVector = loadVector<{
    cases: Array<{
      name: string;
      schema: JsonSchema;
      input: JsonValue;
      expected: { schemaPath: string; rule: string };
    }>;
  }>("../conformance/v1/schema-path-sanitization.json");

  const digest = "sha256:" + "a".repeat(64) as `sha256:${string}`;

  function sampleOutcome(kind: SeamOutcome["kind"]): SeamOutcome {
    switch (kind) {
      case "returned": return { kind: "returned" };
      case "proposed": return { kind: "proposed" };
      case "declared-error": return { kind: "declared-error", code: "NOT_FOUND" };
      case "denied": return { kind: "denied", code: "CALL_NOT_ADMITTED", stage: 1 };
      case "fault": return { kind: "fault", cause: "invalid-input", invalidInput: { schemaPath: "$.<additional>", rule: "additionalProperties" } };
    }
  }

  it("matches 100% of declaredEffectClassCases from seam-fact.json", () => {
    for (const c of seamVector.declaredEffectClassCases) {
      expect(computeDeclaredEffectClass(c.mode, c.changes)).toBe(c.expected);
    }
  });

  it("matches 100% of consequentialPredicateCases from seam-fact.json and treats seam-miss as consequential", () => {
    for (const c of seamVector.consequentialPredicateCases) {
      const fact: InvokedSeamFact = {
        kind: "invoked",
        header: {
          bindingDigest: digest,
          projectionDigest: digest,
          installationId: "inst:1",
          installationDigest: digest,
          interactionId: "seam.op",
          expectedContractDigest: digest,
          actualContractDigest: digest,
          mode: c.declaredEffectClass === "controlled-request" ? "request" : "direct",
          realizationId: "real:1",
          reads: ["doc"],
          changes: c.declaredEffectClass === "read-only" ? [] : ["doc"],
          declaredEffectClass: c.declaredEffectClass,
        },
        certainty: "completed",
        outcome: sampleOutcome(c.outcomeKind),
      };
      expect(isConsequentialSeamFact(fact)).toBe(c.consequential);
    }
    const miss: SeamMissFact = {
      kind: "seam-miss",
      bindingDigest: digest,
      projectionDigest: digest,
      installationId: "inst:1",
      reason: "unknown-interaction",
    };
    expect(isConsequentialSeamFact(miss)).toBe(true);
  });

  it("toInvocationObservation strips non-portable fields, rejects SeamMiss, and validates certainty laws", () => {
    for (const c of seamVector.observationConversion.invokedOutcomes) {
      const fact: InvokedSeamFact = {
        kind: "invoked",
        header: {
          bindingDigest: digest,
          projectionDigest: digest,
          installationId: "inst:1",
          installationDigest: digest,
          interactionId: "seam.op",
          expectedContractDigest: digest,
          actualContractDigest: digest,
          mode: c.mode,
          realizationId: "real:1",
          reads: ["doc"],
          changes: [],
          declaredEffectClass: computeDeclaredEffectClass(c.mode, []),
          callerName: "reader",
          trustTier: "internal",
        },
        certainty: c.certainty,
        outcome: sampleOutcome(c.outcomeKind),
        elapsedNs: 4200,
        wireInputBytes: 64,
        wireOutputBytes: 128,
      };
      if (c.valid) {
        const obs = toInvocationObservation(fact, { trace: "t-1" });
        expect(() => validateInvocationObservation(obs)).not.toThrow();
        expect(obs.resultKind).toBe(c.outcomeKind);
        expect(obs.certainty).toBe(c.certainty);
        expect(obs.correlation).toEqual({ trace: "t-1" });
        for (const stripped of seamVector.observationConversion.strippedFields) {
          expect(stripped in obs).toBe(false);
        }
        expect("stage" in obs).toBe(false);
      } else {
        expect(() => toInvocationObservation(fact)).toThrow(TypeError);
      }
    }

    if (seamVector.observationConversion.rejectSeamMiss) {
      const miss: SeamMissFact = {
        kind: "seam-miss",
        bindingDigest: digest,
        projectionDigest: digest,
        installationId: "inst:1",
        reason: "revoked",
      };
      expect(() => toInvocationObservation(miss)).toThrow(TypeError);
    }
  });

  it("matches 100% of schema-path-sanitization.json without leaking dynamic keys or indices", () => {
    for (const c of pathVector.cases) {
      const projected = projectSanitizedSchemaFailure(c.schema, c.input);
      expect(projected, c.name).toEqual(c.expected);
      expect(Object.isFrozen(projected)).toBe(true);
      expect(projected!.schemaPath).not.toContain("SECRET_");
    }
  });
});

describe("Deliverable 3: Zero-context SeamTap, sovereign AuditSink, SeamMiss, and createHost wiring", () => {
  it("pre-freezes SeamIdentityHeader once, isolates SeamTap from context/errors, and honors tapTiming", async () => {
    class LiveContext {
      readonly actor = "alice";
      readonly secretToken = "TOP_SECRET_BEARER";
      stamp(): string { return `live:${this.actor}`; }
    }

    const defs = {
      readDoc: defineInteraction({
        id: "doc.read",
        input: b.object({ id: b.string() }),
        output: b.object({ text: b.string() }),
        reads: ["document"],
        errors: { NOT_FOUND: b.object({ id: b.string() }) },
      }),
      editDoc: defineInteraction({
        id: "doc.edit",
        input: b.object({
          id: b.string(),
          metadata: b.record(b.string()),
          items: b.array(b.object({ qty: b.integer({ minimum: 1 }) })),
        }),
        output: b.object({ ok: b.boolean() }),
        reads: ["document"],
        changes: ["document"],
      }),
    };
    const compiled = compileInteractions(defs);
    const installed = installInteractions<typeof defs, LiveContext>(compiled, {
      installationId: "host:seam",
      implementations: implementInteractions<typeof defs, LiveContext>(defs, {
        readDoc: (input) => {
          if (input.id === "missing") {
            throw declaredInteractionError(defs.readDoc, "NOT_FOUND", { id: input.id });
          }
          return { text: `body:${input.id}` };
        },
        editDoc: () => ({ ok: true }),
      }),
      requests: createControlRequestContributions<typeof defs, LiveContext>(compiled, {
        editDoc: {
          interaction: compiled.handles.editDoc,
          controlDigest: ("sha256:" + "b".repeat(64)) as `sha256:${string}`,
          previewSchema: b.object({ preview: b.string() }),
          request: (input) => ({ preview: `edit:${input.id}` }),
        },
      }),
      realizationIds: {
        readDoc: { direct: "r:read" },
        editDoc: { direct: "r:edit:direct", request: "r:edit:request" },
      },
    });
    const projection = projectInteractions(compiled, {
      readDoc: { interaction: compiled.handles.readDoc, modes: ["direct"] },
      editDoc: { interaction: compiled.handles.editDoc, modes: ["direct", "request"] },
    });

    const tapFacts: SeamFact[] = [];
    const tapArgCounts: number[] = [];
    const auditEntries: Array<{ fact: SeamFact; context: LiveContext }> = [];
    const auditErrors: Array<{ error: unknown; fact: SeamFact }> = [];

    let shouldFailAudit = false;
    const auditSink: AuditSink<LiveContext> = {
      // default when is "all" -> must record successful read-only invocations too!
      async record(fact, ctx) {
        if (shouldFailAudit) throw new Error("audit storage down");
        auditEntries.push({ fact, context: ctx });
      },
      onError(error, fact) {
        auditErrors.push({ error, fact });
      },
    };

    const bound = bindProjection(projection, installed.installation, {
      admit: ({ context, input }) =>
        (input as { id?: string })?.id === "denied"
          ? { decision: "deny", reason: "internal policy secret reason", code: "POLICY_DENIED" }
          : context.actor === "alice"
            ? { decision: "allow" }
            : { decision: "deny", reason: "unknown actor" },
      tap(fact) {
        tapArgCounts.push(arguments.length);
        tapFacts.push(fact);
        // Throwing in tap MUST NOT alter invocation truth or prevent audit delivery
        throw new Error("tap ring buffer full");
      },
      audit: auditSink,
      trustTier: "tier-internal",
      callerName: "workspace-ui",
    });
    if (bound.status !== "bound") throw new Error("did not bind");

    const ctx = new LiveContext();
    const caller = bound.binding.connect();

    // 1. Two read calls share the EXACT same pre-frozen SeamIdentityHeader reference
    await expect(caller.call(projection.handles.readDoc, { id: "1" }, ctx)).resolves.toEqual({ text: "body:1" });
    await expect(caller.call(projection.handles.readDoc, { id: "2" }, ctx)).resolves.toEqual({ text: "body:2" });

    expect(tapFacts).toHaveLength(2);
    expect(tapArgCounts).toEqual([1, 1]);
    const f0 = tapFacts[0] as InvokedSeamFact;
    const f1 = tapFacts[1] as InvokedSeamFact;
    expect(f0.kind).toBe("invoked");
    expect(f0.header).toBe(f1.header); // pre-frozen once at bind time!
    expect(Object.isFrozen(f0.header)).toBe(true);
    expect(f0.header.declaredEffectClass).toBe("read-only");
    expect(f0.header.trustTier).toBe("tier-internal");
    expect(f0.header.callerName).toBe("workspace-ui");
    expect(f0.outcome).toEqual({ kind: "returned" });
    expect(typeof f0.elapsedNs).toBe("number");
    expect(f0.elapsedNs!).toBeGreaterThanOrEqual(0);

    // Audit received live typed context by exact reference (zero JSON round-trip!)
    expect(auditEntries).toHaveLength(2);
    expect(auditEntries[0]!.context).toBe(ctx);
    expect(auditEntries[0]!.context.stamp()).toBe("live:alice");

    // 2. Declared error -> zero payload (code only, no details)
    await expect(caller.call(projection.handles.readDoc, { id: "missing" }, ctx)).rejects.toThrow();
    const errFact = tapFacts[2] as InvokedSeamFact;
    expect(errFact.outcome).toEqual({ kind: "declared-error", code: "NOT_FOUND" });
    expect("details" in errFact.outcome).toBe(false);

    // 3. Denied at stage 0 (root) and stage 1 (restricted child), zero reason leak
    await expect(caller.call(projection.handles.readDoc, { id: "denied" }, ctx)).rejects.toThrow();
    const deniedRoot = tapFacts[3] as InvokedSeamFact;
    expect(deniedRoot.outcome).toEqual({ kind: "denied", code: "POLICY_DENIED", stage: 0 });
    expect("reason" in deniedRoot.outcome).toBe(false);

    const child = restrictBinding(bound.binding, {
      projection,
      admit: () => ({ decision: "deny", reason: "child secret reason", code: "CHILD_BLOCKED" }),
    });
    if (child.status !== "bound") throw new Error("child did not bind");
    await expect(child.binding.connect().call(projection.handles.readDoc, { id: "1" }, ctx)).rejects.toThrow();
    const deniedChild = tapFacts[4] as InvokedSeamFact;
    expect(deniedChild.outcome).toEqual({ kind: "denied", code: "CHILD_BLOCKED", stage: 1 });
    expect(deniedChild.header.trustTier).toBe("tier-internal");

    // 4. Request mode proposed -> controlled-request
    await expect(
      caller.request(projection.handles.editDoc, { id: "1", metadata: { a: "b" }, items: [{ qty: 2 }] }, ctx),
    ).resolves.toEqual({ preview: "edit:1" });
    const reqFact = tapFacts[5] as InvokedSeamFact;
    expect(reqFact.header.declaredEffectClass).toBe("controlled-request");
    expect(reqFact.outcome).toEqual({ kind: "proposed" });
    expect(reqFact.certainty).toBe("not-started");

    // 5. Invalid input sanitizes dynamic record keys and array indices in SeamFact!
    await expect(
      caller.call(
        projection.handles.editDoc,
        { id: "1", metadata: { SECRET_KEY_999: 123 as unknown as string }, items: [{ qty: 1 }] },
        ctx,
      ),
    ).rejects.toThrow();
    const badRecord = tapFacts[6] as InvokedSeamFact;
    expect(badRecord.outcome).toEqual({
      kind: "fault",
      cause: "invalid-input",
      invalidInput: { schemaPath: "$.metadata.<additional>", rule: "type" },
    });
    expect(JSON.stringify(badRecord)).not.toContain("SECRET_KEY_999");

    await expect(
      caller.call(
        projection.handles.editDoc,
        { id: "1", metadata: {}, items: [{ qty: 3 }, { qty: 0 }] },
        ctx,
      ),
    ).rejects.toThrow();
    const badArray = tapFacts[7] as InvokedSeamFact;
    expect(badArray.outcome).toEqual({
      kind: "fault",
      cause: "invalid-input",
      invalidInput: { schemaPath: "$.items[*].qty", rule: "minimum" },
    });

    // 6. Audit sink failure invokes onError and NEVER changes invocation certainty or result
    shouldFailAudit = true;
    await expect(caller.call(projection.handles.readDoc, { id: "3" }, ctx)).resolves.toEqual({ text: "body:3" });
    expect(auditErrors).toHaveLength(1);
    expect((auditErrors[0]!.error as Error).message).toBe("audit storage down");
    shouldFailAudit = false;

    // 7. tapTiming: "off" omits elapsedNs
    const untimedFacts: SeamFact[] = [];
    const untimed = bindProjection(projection, installed.installation, {
      admit: () => ({ decision: "allow" }),
      tap: (fact) => { untimedFacts.push(fact); },
      tapTiming: "off",
    });
    if (untimed.status !== "bound") throw new Error("did not bind");
    await untimed.binding.connect().call(projection.handles.readDoc, { id: "1" }, ctx);
    expect(untimedFacts).toHaveLength(1);
    expect("elapsedNs" in untimedFacts[0]!).toBe(false);
  });

  it("supports AuditSink when: 'consequential' and custom predicates", async () => {
    const defs = {
      read: defineInteraction({ id: "audit.read", output: b.string(), reads: ["item"] }),
      write: defineInteraction({ id: "audit.write", input: b.string(), output: b.string(), changes: ["item"] }),
    };
    const compiled = compileInteractions(defs);
    const installed = installInteractions(compiled, {
      installationId: "audit:inst",
      realizationIds: directRealizationIds(compiled, "v1"),
      implementations: implementInteractions(defs, {
        read: () => "ok",
        write: (value) => value,
      }),
    });
    const projection = projectAllDirect(compiled);
    const consequentialFacts: SeamFact[] = [];
    const bound = bindProjection(projection, installed.installation, {
      admit: () => ({ decision: "allow" }),
      audit: {
        when: "consequential",
        record(fact) { consequentialFacts.push(fact); },
      },
    });
    if (bound.status !== "bound") throw new Error("did not bind");
    const caller = bound.binding.connect();

    await caller.call(projection.handles.read);
    expect(consequentialFacts).toHaveLength(0); // successful read-only skipped!

    await caller.call(projection.handles.write, "hello");
    expect(consequentialFacts).toHaveLength(1);
    expect((consequentialFacts[0] as InvokedSeamFact).header.declaredEffectClass).toBe("direct-mutation");
  });

  it("emits SeamMiss facts for unknown-interaction, disallowed-mode, revoked, and Handoff stale-binding/unknown/mode misses", async () => {
    const defs = {
      read: defineInteraction({ id: "miss.read", output: b.string() }),
      other: defineInteraction({ id: "miss.other", output: b.string() }),
    };
    const compiled = compileInteractions(defs);
    const installed = installInteractions(compiled, {
      installationId: "miss:inst",
      realizationIds: directRealizationIds(compiled, "v1"),
      implementations: implementInteractions(defs, {
        read: () => "ok",
        other: () => "other",
      }),
    });
    const projRead = projectInteractions(compiled, { read: "direct" });
    const projOther = projectInteractions(compiled, { other: "direct" });

    const misses: SeamMissFact[] = [];
    const boundRead = bindProjection(projRead, installed.installation, {
      admit: () => ({ decision: "allow" }),
      tap: (fact) => { if (fact.kind === "seam-miss") misses.push(fact); },
      trustTier: "edge",
      callerName: "reader",
    });
    const boundOther = bindProjection(projOther, installed.installation, {
      admit: () => ({ decision: "allow" }),
    });
    if (boundRead.status !== "bound" || boundOther.status !== "bound") throw new Error("did not bind");

    // 1. Foreign resolved interaction in rawInvoke -> unknown-interaction
    const foreignResolved = boundOther.binding.resolve("miss.other")!;
    await expect(
      boundRead.binding.invoke({ interaction: foreignResolved, mode: "direct", input: null }),
    ).rejects.toThrow();

    // 2. Disallowed mode on known resolved interaction -> disallowed-mode
    const ownResolved = boundRead.binding.resolve("miss.read")!;
    await expect(
      boundRead.binding.invoke({ interaction: ownResolved, mode: "request", input: null }),
    ).rejects.toThrow();

    // 3. Foreign handle on createCaller -> unknown-interaction
    await expect(
      boundRead.binding.connect().call(projOther.handles.other as never),
    ).rejects.toThrow();

    // 4. Handoff stale-binding, unknown-interaction, disallowed-mode
    const validInv = await createHandoffInvocation(boundRead.binding.manifest, "miss.read", "direct", null);
    const staleInv = { ...validInv, bindingDigest: ("sha256:" + "f".repeat(64)) as `sha256:${string}` };
    await expect(executeHandoff(boundRead.binding, staleInv, undefined)).rejects.toMatchObject({
      code: "STALE_BINDING",
    });
    const unknownInv = { ...validInv, interactionId: "miss.other" };
    await expect(executeHandoff(boundRead.binding, unknownInv, undefined)).rejects.toMatchObject({
      code: "INTERACTION_NOT_EXPOSED",
    });
    const badModeInv = { ...validInv, mode: "request" as const };
    await expect(executeHandoff(boundRead.binding, badModeInv, undefined)).rejects.toMatchObject({
      code: "MODE_NOT_EXPOSED",
    });

    // 5. Revoked binding -> revoked
    boundRead.controller.revoke();
    const revokedOutcome = await boundRead.binding.invoke({ interaction: ownResolved, mode: "direct", input: null });
    expect(revokedOutcome.result).toEqual({ kind: "fault", cause: "revoked" });

    expect(misses.map((m) => m.reason)).toEqual([
      "unknown-interaction",
      "disallowed-mode",
      "unknown-interaction",
      "stale-binding",
      "unknown-interaction",
      "disallowed-mode",
      "revoked",
    ]);
    for (const m of misses) {
      expect(m.trustTier).toBe("edge");
      expect(m.callerName).toBe("reader");
      expect(m.bindingDigest).toBe(boundRead.binding.manifest.bindingDigest);
    }
  });

  it("wires tap, tapTiming, audit, trustTier, and callerName through createHost", async () => {
    type Actor = { readonly name: string; readonly role: "reader" | "admin" };
    const tapFacts: SeamFact[] = [];
    const audited: Array<{ callerName?: string; trustTier?: string; actor: Actor }> = [];

    const host = createHost(
      {
        getDoc: defineInteraction({ id: "ch.get", input: b.string(), output: b.string(), reads: ["doc"] }),
        saveDoc: defineInteraction({ id: "ch.save", input: b.string(), output: b.string(), changes: ["doc"] }),
      },
      {
        installationId: "ch:inst",
        realizationVersion: "v1",
        handlers: {
          getDoc: (id: string, _actor: Actor) => `doc:${id}`,
          saveDoc: (id: string, _actor: Actor) => `saved:${id}`,
        },
        callers: {
          viewer: { direct: ["getDoc"], admit: () => true },
          editor: { direct: ["getDoc", "saveDoc"], admit: (actor) => actor.role === "admin", trustTier: "privileged" },
        },
        tap: (fact) => { tapFacts.push(fact); },
        tapTiming: "total",
        audit: {
          record(fact, actor) {
            if (fact.kind === "invoked") {
              audited.push({
                callerName: fact.header.callerName,
                trustTier: fact.header.trustTier,
                actor,
              });
            }
          },
        },
        trustTier: "standard",
      },
    );

    const viewerActor: Actor = { name: "bob", role: "reader" };
    const adminActor: Actor = { name: "ada", role: "admin" };

    await expect(host.callers.viewer.getDoc("1", viewerActor)).resolves.toBe("doc:1");
    await expect(host.callers.editor.saveDoc("1", adminActor)).resolves.toBe("saved:1");
    const tryDenied = await host.tryCallers.editor.saveDoc("2", viewerActor);
    expect(tryDenied.kind).toBe("denied");

    expect(tapFacts).toHaveLength(3);
    expect(audited).toEqual([
      { callerName: "viewer", trustTier: "standard", actor: viewerActor },
      { callerName: "editor", trustTier: "privileged", actor: adminActor },
      { callerName: "editor", trustTier: "privileged", actor: viewerActor },
    ]);
    // Live actor reference preserved
    expect(audited[0]!.actor).toBe(viewerActor);
    expect(audited[1]!.actor).toBe(adminActor);
  });
});

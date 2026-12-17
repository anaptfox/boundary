import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  JsonError,
  ProgramError,
  b,
  canonicalJson,
  classifyContractDiff,
  classifyModesDiff,
  classifyProjectionDiff,
  contractCompatibility,
  createInteractionDescriptor,
  createProgram,
  footprintSubsumes,
  normalizeJson,
  projectSanitizedSchemaIssue,
  projectSanitizedSchemaPath,
  resolveFootprints,
  scopedObservationFootprints,
  validateFootprint,
  validateFootprintPlaceholders,
  validateSchemaValue,
  type InteractionContract,
  type InteractionMode,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type ProjectionManifest,
} from "@foxworth/boundary/program";
import {
  assessProjection,
  compileInteractions,
  defineInteraction,
  directRealizationIds,
  implementInteractions,
  installInteractions,
  projectAllDirect,
} from "@foxworth/boundary";
import { createPlan, preflightPlan } from "@foxworth/boundary/plan";

function readConformance<T>(name: string): T {
  return JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../conformance/v1/${name}.json`, import.meta.url)),
      "utf8",
    ),
  ) as T;
}

describe("Wave 1A: iterative normalizeJson and canonicalJson", () => {
  it("normalizes, re-copies, and canonicalizes depth 5,000+ nested objects and arrays without stack overflow", () => {
    const depth = 5_200;
    let deepObj: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < depth; i += 1) deepObj = { next: deepObj };

    const normalizedObj = normalizeJson(deepObj) as JsonObject;
    expect(Object.isFrozen(normalizedObj)).toBe(true);
    // Re-normalizing an owned snapshot exercises iterative copyOwned.
    const copiedObj = normalizeJson(normalizedObj) as JsonObject;
    expect(copiedObj !== normalizedObj).toBe(true);
    const serializedObj = canonicalJson(normalizedObj);
    expect(serializedObj.startsWith('{"next":{"next":')).toBe(true);
    expect(serializedObj.includes('"leaf":"ok"')).toBe(true);

    let deepArr: unknown[] = [1];
    for (let i = 0; i < depth; i += 1) deepArr = [deepArr];
    const normalizedArr = normalizeJson(deepArr);
    const copiedArr = normalizeJson(normalizedArr);
    expect(copiedArr !== normalizedArr).toBe(true);
    const serializedArr = canonicalJson(normalizedArr);
    expect(serializedArr.startsWith("[[[")).toBe(true);
    expect(serializedArr.endsWith("]]]")).toBe(true);
  });

  it("preserves __proto__ as own data, sorts UTF-8 keys, allows DAGs, and preserves all rejection laws", () => {
    const withProto = JSON.parse('{"z":1,"__proto__":{"polluted":true},"a":2}') as Record<string, unknown>;
    const normalized = normalizeJson(withProto) as JsonObject;
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
    expect(Object.keys(normalized)).toEqual(["__proto__", "a", "z"]);
    expect(canonicalJson(normalized)).toBe('{"__proto__":{"polluted":true},"a":2,"z":1}');

    // Shared sibling reference (DAG) is valid, not a cycle.
    const shared = { k: 1 };
    expect(normalizeJson([shared, shared])).toEqual([{ k: 1 }, { k: 1 }]);

    // True cycle is rejected.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => normalizeJson(cyclic)).toThrow(JsonError);
    try {
      normalizeJson(cyclic);
    } catch (error) {
      expect((error as JsonError).code).toBe("JSON_CYCLIC_REFERENCE");
    }

    // Array hole, undefined, non-plain prototype, accessor, non-enumerable, symbol key.
    const sparse = new Array(2);
    sparse[0] = 1;
    expect(() => normalizeJson(sparse)).toThrow(/JSON_ARRAY_HOLE/);
    expect(() => normalizeJson({ a: undefined })).toThrow(/JSON_UNDEFINED/);
    expect(() => normalizeJson(new Date())).toThrow(/JSON_NON_PLAIN_OBJECT/);
    expect(() => normalizeJson({ get x() { return 1; } })).toThrow(/JSON_ACCESSOR_PROPERTY/);
    const hidden = {};
    Object.defineProperty(hidden, "secret", { value: 1, enumerable: false });
    expect(() => normalizeJson(hidden)).toThrow(/JSON_NON_ENUMERABLE_PROPERTY/);
    expect(() => normalizeJson({ [Symbol("s")]: 1 })).toThrow(/JSON_SYMBOL_KEY/);
    expect(() => normalizeJson(Number.NaN)).toThrow(/JSON_NON_FINITE_NUMBER/);
    expect(Object.is(normalizeJson(-0), 0)).toBe(true);
  });
});

describe("Wave 1A: closed-object output compatibility", () => {
  type CompatibilityVector = {
    version: 1;
    defaults: InteractionContract;
    cases: Array<{
      name: string;
      compatible: boolean;
      expected: Partial<InteractionContract>;
      offered: Partial<InteractionContract>;
    }>;
  };
  const vectors = readConformance<CompatibilityVector>("contract-compatibility");

  it("passes 100% of contract-compatibility.json conformance vectors", () => {
    for (const testCase of vectors.cases) {
      const result = contractCompatibility(
        { ...vectors.defaults, ...testCase.expected },
        { ...vectors.defaults, ...testCase.offered },
      );
      expect(result.compatible, testCase.name).toBe(testCase.compatible);
    }
  });

  it("rejects both required and optional extra fields on closed outputs and rejects open offered outputs", () => {
    const closedExpected: InteractionContract = {
      ...vectors.defaults,
      outputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    };
    const withRequiredExtra: InteractionContract = {
      ...closedExpected,
      outputSchema: {
        type: "object",
        properties: { id: { type: "string" }, secret: { type: "string" } },
        required: ["id", "secret"],
        additionalProperties: false,
      },
    };
    const withOptionalExtra: InteractionContract = {
      ...closedExpected,
      outputSchema: {
        type: "object",
        properties: { id: { type: "string" }, secret: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    };
    const openOffered: InteractionContract = {
      ...closedExpected,
      outputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: true,
      },
    };
    expect(contractCompatibility(closedExpected, withRequiredExtra).compatible).toBe(false);
    expect(contractCompatibility(closedExpected, withOptionalExtra).compatible).toBe(false);
    expect(contractCompatibility(closedExpected, openOffered).compatible).toBe(false);
  });

  it("propagates closed-object output rejection to assessProjection and preflightPlan", () => {
    const expectedDefs = {
      read: defineInteraction({
        id: "items.read",
        input: b.object({ id: b.string() }),
        output: b.object({ id: b.string() }),
        reads: ["items:{input.id}"],
      }),
    };
    const actualDefs = {
      read: defineInteraction({
        id: "items.read",
        input: b.object({ id: b.string() }),
        output: b.object({ id: b.string(), secret: b.optional(b.string()) }),
        reads: ["items:{input.id}"],
      }),
    };
    const expectedCompiled = compileInteractions(expectedDefs);
    const actualCompiled = compileInteractions(actualDefs);
    const projection = projectAllDirect(expectedCompiled);
    const installed = installInteractions(actualCompiled, {
      installationId: "inst:1",
      realizationIds: directRealizationIds(actualCompiled, "v1"),
      implementations: implementInteractions(actualDefs, {
        read: ({ id }) => ({ id, secret: "leaked" }),
      }),
    });
    const assessment = assessProjection(projection.manifest, installed.installation.manifest);
    expect(assessment.status).toBe("mismatch");
    expect(assessment.issues[0]?.reason).toBe("incompatible-contract");

    const plan = createPlan({
      id: "plan-1",
      steps: [
        {
          id: "step-1",
          alias: "read",
          interactionId: "items.read",
          mode: "direct",
          inputs: { id: { kind: "literal", value: "doc-1" } },
          dependsOn: [],
        },
      ],
    });
    const fakeBindingManifest = {
      version: 1 as const,
      bindingDigest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const,
      projectionDigest: projection.manifest.projectionDigest,
      installationId: "inst:1",
      installationDigest: installed.installation.manifest.installationDigest,
      expectedProgramDigest: expectedCompiled.program.programDigest,
      actualProgramDigest: actualCompiled.program.programDigest,
      expectedProgram: expectedCompiled.program,
      actualProgram: actualCompiled.program,
      actualCatalog: installed.installation.manifest.catalog,
      interactions: [
        {
          alias: "read",
          interactionId: "items.read",
          expectedContractDigest: expectedCompiled.program.interactions[0]!.contractDigest,
          actualContractDigest: actualCompiled.program.interactions[0]!.contractDigest,
          inputArity: 1 as const,
          mode: "direct" as const,
          realizationId: "v1",
        },
      ],
    };
    const report = preflightPlan(plan, fakeBindingManifest, expectedCompiled.program);
    expect(report.ready).toBe(false);
    expect(report.issues[0]?.reason).toBe("contract-mismatch");
  });
});

describe("Wave 1A: fail-closed scoped footprints", () => {
  type FootprintVectors = {
    version: 1;
    valid: string[];
    invalid: string[];
    subsumption: Array<{ expected: string; offered: string; subsumes: boolean }>;
    resolution: Array<{ templates: string[]; input: JsonValue; expectedResolved: string[] }>;
    resolutionErrors: Array<{ name: string; templates: string[]; input: JsonValue; code: string }>;
    compilePlaceholderChecks: Array<{
      name: string;
      templates: string[];
      inputSchema: JsonSchema;
      valid: boolean;
      code?: string;
    }>;
  };
  const vectors = readConformance<FootprintVectors>("scoped-footprints");

  it("verifies valid, invalid, subsumption, and resolution vectors", () => {
    for (const value of vectors.valid) expect(validateFootprint(value)).toBe(value);
    for (const value of vectors.invalid) expect(() => validateFootprint(value)).toThrow(ProgramError);
    for (const entry of vectors.subsumption) {
      expect(footprintSubsumes(entry.expected, entry.offered), `${entry.expected} >= ${entry.offered}`).toBe(
        entry.subsumes,
      );
    }
    for (const entry of vectors.resolution) {
      expect(resolveFootprints(entry.templates, entry.input)).toEqual(entry.expectedResolved);
    }
  });

  it("fails closed with UNRESOLVED_FOOTPRINT_PLACEHOLDER on all resolutionErrors without falling back", () => {
    for (const entry of vectors.resolutionErrors) {
      let caught: unknown;
      try {
        resolveFootprints(entry.templates, entry.input);
      } catch (error) {
        caught = error;
      }
      expect(caught, entry.name).toBeInstanceOf(ProgramError);
      expect((caught as ProgramError).code, entry.name).toBe(entry.code);
    }
    // Inherited prototype property must never resolve as input data.
    expect(() => resolveFootprints(["doc:{input.toString}"], {})).toThrow(ProgramError);
  });

  it("validates placeholder schemas at compile time via validateFootprintPlaceholders and createInteractionDescriptor", () => {
    for (const check of vectors.compilePlaceholderChecks) {
      const contract: InteractionContract = {
        version: 1,
        id: "document.read",
        inputSchema: check.inputSchema,
        outputSchema: { type: "object", additionalProperties: false },
        reads: check.templates,
        changes: [],
      };
      if (check.valid) {
        expect(() => validateFootprintPlaceholders(check.templates, check.inputSchema), check.name).not.toThrow();
        expect(() => createInteractionDescriptor({ contract }), check.name).not.toThrow();
      } else {
        let directErr: unknown;
        try {
          validateFootprintPlaceholders(check.templates, check.inputSchema);
        } catch (error) {
          directErr = error;
        }
        expect(directErr, check.name).toBeInstanceOf(ProgramError);
        expect((directErr as ProgramError).code, check.name).toBe(check.code);

        let compileErr: unknown;
        try {
          createInteractionDescriptor({ contract });
        } catch (error) {
          compileErr = error;
        }
        expect(compileErr, check.name).toBeInstanceOf(ProgramError);
        expect((compileErr as ProgramError).code, check.name).toBe(check.code);
      }
    }
  });

  it("omits unresolved scoped observation fields cleanly instead of synthesizing a coarse prefix", () => {
    expect(scopedObservationFootprints(["doc:{input.id}"], ["audit:{input.org}"], { id: "", org: "acme" })).toEqual({
      scopedChanges: ["audit:acme"],
    });
    expect(scopedObservationFootprints(["doc:{input.id}"], [], {})).toEqual({});
  });
});

describe("Wave 1A: static schema-path sanitization projector", () => {
  type SanitizationVectors = {
    version: 1;
    cases: Array<{
      name: string;
      schema: JsonSchema;
      input: JsonValue;
      expected: { schemaPath: string; rule: string };
    }>;
  };
  const vectors = readConformance<SanitizationVectors>("schema-path-sanitization");

  it("passes 100% of schema-path-sanitization.json conformance vectors while preserving host paths", () => {
    for (const testCase of vectors.cases) {
      const issues = validateSchemaValue(testCase.schema, testCase.input, "input");
      expect(issues.length, testCase.name).toBeGreaterThan(0);
      const first = issues[0]!;
      expect(first.rule, testCase.name).toBe(testCase.expected.rule);
      expect(projectSanitizedSchemaPath(testCase.schema, testCase.input, first), testCase.name).toBe(
        testCase.expected.schemaPath,
      );
      expect(projectSanitizedSchemaIssue(testCase.schema, testCase.input, first), testCase.name).toEqual(
        testCase.expected,
      );
    }

    // Verify unredacted host path is preserved separately from sanitized schemaPath.
    const secretCase = vectors.cases.find((c) => c.name === "additional-property-secret-key-redacted")!;
    const secretIssue = validateSchemaValue(secretCase.schema, secretCase.input, "input")[0]!;
    expect(secretIssue.path).toBe("input.SECRET_API_KEY_999");
    expect(projectSanitizedSchemaPath(secretCase.schema, secretCase.input, secretIssue)).toBe("$.<additional>");
  });

  it("redacts propertyNames failures and falls back cleanly for synthetic issues", () => {
    const schema: JsonSchema = {
      type: "object",
      propertyNames: { type: "string", pattern: "^[a-z]+$" },
      additionalProperties: {
        type: "object",
        properties: { count: { type: "integer", minimum: 1 } },
        required: ["count"],
        additionalProperties: false,
      },
    };
    const issues = validateSchemaValue(schema, { SECRET_BAD_KEY: { count: 0 } }, "input");
    expect(issues.map((i) => projectSanitizedSchemaIssue(schema, { SECRET_BAD_KEY: { count: 0 } }, i))).toEqual([
      { schemaPath: "$.<additional>", rule: "propertyNames" },
      { schemaPath: "$.<additional>.count", rule: "minimum" },
    ]);
    // Synthetic issue (not produced by validateSchemaValue) uses the static schema walker.
    expect(
      projectSanitizedSchemaPath(schema, {}, { path: "input.LEAKED_KEY.count", message: "bad" }),
    ).toBe("$.<additional>.count");
  });
});

describe("Wave 1A: exhaustive authority-diff classification", () => {
  type AuthorityVectors = {
    version: 1;
    defaults: InteractionContract;
    contractCases: Array<{
      name: string;
      before: Partial<InteractionContract>;
      after: Partial<InteractionContract>;
      expected: {
        verdict: string;
        callerBreaking: boolean;
        dimensions?: Record<string, string>;
        indeterminateReasons?: string[];
      };
    }>;
    projectionCases: Array<{
      name: string;
      beforeModes: InteractionMode[];
      afterModes: InteractionMode[];
      expected: {
        verdict: string;
        callerBreaking: boolean;
      };
    }>;
  };
  const vectors = readConformance<AuthorityVectors>("authority-diff");

  it("passes 100% of authority-diff.json contractCases without policy flags", () => {
    for (const testCase of vectors.contractCases) {
      const before: InteractionContract = { ...vectors.defaults, ...testCase.before };
      const after: InteractionContract = { ...vectors.defaults, ...testCase.after };
      const diff = classifyContractDiff(before, after);
      expect(diff.verdict, testCase.name).toBe(testCase.expected.verdict);
      expect(diff.callerBreaking, testCase.name).toBe(testCase.expected.callerBreaking);
      expect("requiresHumanReview" in diff, testCase.name).toBe(false);
      expect(diff.delta.existingCallers.compatible, testCase.name).toBe(!testCase.expected.callerBreaking);
      if (testCase.expected.dimensions) {
        for (const [dim, expectedVerdict] of Object.entries(testCase.expected.dimensions)) {
          expect(diff.dimensions[dim as keyof typeof diff.dimensions], `${testCase.name}.${dim}`).toBe(
            expectedVerdict,
          );
        }
      }
      if (testCase.expected.indeterminateReasons) {
        expect(diff.indeterminateReasons, testCase.name).toEqual(testCase.expected.indeterminateReasons);
      }
    }
  });

  it("passes 100% of authority-diff.json projectionCases via classifyProjectionDiff and classifyModesDiff", () => {
    const descriptor = createInteractionDescriptor({ contract: vectors.defaults });
    const program = createProgram([descriptor]);
    const makeProjection = (modes: InteractionMode[]): ProjectionManifest => ({
      version: 1,
      program,
      interactions: modes.length === 0
        ? []
        : [
            {
              alias: "edit",
              interactionId: descriptor.contract.id,
              expectedContractDigest: descriptor.contractDigest,
              inputArity: 1,
              modes,
            },
          ],
      projectionDigest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });

    for (const testCase of vectors.projectionCases) {
      const modeResult = classifyModesDiff(testCase.beforeModes, testCase.afterModes);
      expect(modeResult.verdict, `${testCase.name} modes`).toBe(testCase.expected.verdict);
      expect(modeResult.callerBreaking, `${testCase.name} modes`).toBe(testCase.expected.callerBreaking);

      const projDiff = classifyProjectionDiff(
        makeProjection(testCase.beforeModes),
        makeProjection(testCase.afterModes),
      );
      expect(projDiff.verdict, testCase.name).toBe(testCase.expected.verdict);
      expect(projDiff.callerBreaking, testCase.name).toBe(testCase.expected.callerBreaking);
      expect("requiresHumanReview" in projDiff, testCase.name).toBe(false);
    }
  });

  it("detects not-schema-changed, combinator-changed, error, and traits dimensions independently", () => {
    const base = vectors.defaults;
    const notDiff = classifyContractDiff(
      { ...base, inputSchema: { type: "object", properties: { id: { type: "string", not: { const: "a" } } }, required: ["id"], additionalProperties: false } },
      { ...base, inputSchema: { type: "object", properties: { id: { type: "string", not: { const: "b" } } }, required: ["id"], additionalProperties: false } },
    );
    expect(notDiff.verdict).toBe("indeterminate");
    expect(notDiff.indeterminateReasons).toEqual(["not-schema-changed"]);

    const combDiff = classifyContractDiff(
      { ...base, outputSchema: { oneOf: [{ type: "number" }, { type: "integer" }] } },
      { ...base, outputSchema: { oneOf: [{ type: "number", minimum: 0 }, { type: "integer" }] } },
    );
    expect(combDiff.verdict).toBe("indeterminate");
    expect(combDiff.indeterminateReasons).toEqual(["combinator-changed"]);

    const traitAdded = classifyContractDiff(base, { ...base, idempotencyKey: "req.id" });
    expect(traitAdded.dimensions.traits).toBe("narrowed");
    expect(traitAdded.callerBreaking).toBe(false);

    const traitDropped = classifyContractDiff({ ...base, idempotencyKey: "req.id" }, base);
    expect(traitDropped.dimensions.traits).toBe("breaking");
    expect(traitDropped.callerBreaking).toBe(true);
  });
});

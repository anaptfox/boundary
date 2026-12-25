import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  admitAll,
  b,
  bindProjection,
  compileInteractions,
  createHost,
  declaredInteractionError,
  defineInteraction,
  directRealizationIds,
  implementInteractions,
  installInteractions,
  projectInteractions,
  type InvokedSeamFact,
  type SeamMissFact,
} from "@foxworth/boundary";
import {
  classifyContractDiff,
  createProgram,
  type ProjectionManifest,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import {
  BoundedBucketMap,
  BoundedCounterMap,
  BoundedLruMap,
  TELEMETRY_SCHEMA_VERSION,
  UNTRUSTED_EXTERNAL_TIER,
  analyzeBoundaryDebt,
  createRingBufferTap,
  createTelemetryAggregator,
  type BoundaryDebtReport,
  type OverbroadProjectionFinding,
} from "@foxworth/boundary/telemetry";

const DIGEST_A = `sha256:${"a".repeat(64)}` as Sha256Digest;
const DIGEST_B = `sha256:${"b".repeat(64)}` as Sha256Digest;
const DIGEST_C = `sha256:${"c".repeat(64)}` as Sha256Digest;
const DIGEST_D = `sha256:${"d".repeat(64)}` as Sha256Digest;

interface DebtConformanceVector {
  version: number;
  requiredTopLevelFields: string[];
  requiredCompletenessFields: string[];
  requiredGuardrailFields: string[];
  findingKinds: string[];
  scenarios: Array<{
    name: string;
    completeness: {
      observed: number;
      dropped: number;
      evicted: number;
      overflowed: number;
    };
    expectedComplete: boolean;
    expectedOverbroadDisposition: "candidate-narrowing" | "indeterminate-under-lag";
    expectedNarrowingCandidatePresent: boolean;
  }>;
}

function loadDebtVector(): DebtConformanceVector {
  return JSON.parse(
    readFileSync(new URL("../conformance/v1/debt-report.json", import.meta.url), "utf8"),
  ) as DebtConformanceVector;
}

function makeManifest(
  projectionDigest: Sha256Digest,
  interactionIds: readonly string[],
): ProjectionManifest {
  const program = createProgram([]);
  return {
    version: 1,
    program,
    projectionDigest,
    interactions: interactionIds.map((id) => ({
      alias: id,
      interactionId: id,
      expectedContractDigest: DIGEST_C,
      inputArity: 1,
      modes: ["direct"],
    })),
  };
}

function makeInvokedFact(overrides: {
  interactionId?: string;
  bindingDigest?: Sha256Digest;
  projectionDigest?: Sha256Digest;
  trustTier?: string;
  callerName?: string;
  certainty?: InvokedSeamFact["certainty"];
  outcome?: InvokedSeamFact["outcome"];
  elapsedNs?: number;
} = {}): InvokedSeamFact {
  return Object.freeze({
    kind: "invoked" as const,
    header: Object.freeze({
      bindingDigest: overrides.bindingDigest ?? DIGEST_A,
      projectionDigest: overrides.projectionDigest ?? DIGEST_B,
      installationId: "inst-1",
      installationDigest: DIGEST_C,
      interactionId: overrides.interactionId ?? "doc.read",
      expectedContractDigest: DIGEST_D,
      actualContractDigest: DIGEST_D,
      mode: "direct" as const,
      realizationId: "real-1",
      reads: Object.freeze(["doc"]),
      changes: Object.freeze([]),
      declaredEffectClass: "read-only" as const,
      ...(overrides.callerName === undefined ? {} : { callerName: overrides.callerName }),
      ...(overrides.trustTier === undefined ? {} : { trustTier: overrides.trustTier }),
    }),
    certainty: overrides.certainty ?? "completed",
    outcome: overrides.outcome ?? Object.freeze({ kind: "returned" as const }),
    ...(overrides.elapsedNs === undefined ? {} : { elapsedNs: overrides.elapsedNs }),
  });
}

function makeMissFact(overrides: {
  reason?: SeamMissFact["reason"];
  trustTier?: string;
  projectionDigest?: Sha256Digest;
  bindingDigest?: Sha256Digest;
} = {}): SeamMissFact {
  return Object.freeze({
    kind: "seam-miss" as const,
    bindingDigest: overrides.bindingDigest ?? DIGEST_A,
    projectionDigest: overrides.projectionDigest ?? DIGEST_B,
    installationId: "inst-1",
    reason: overrides.reason ?? "unknown-interaction",
    ...(overrides.trustTier === undefined ? {} : { trustTier: overrides.trustTier }),
  });
}

describe("RingBufferTap", () => {
  it("preserves exact conservation law observed === drained + buffered + dropped at every step", () => {
    for (const dropPolicy of ["drop-newest", "drop-oldest"] as const) {
      const ring = createRingBufferTap({ capacity: 4, dropPolicy });

      const assertConservation = () => {
        const s = ring.stats();
        expect(s.observed).toBe(s.drained + s.buffered + s.dropped);
      };

      assertConservation();
      for (let i = 0; i < 10; i += 1) {
        const ret = ring.tap(makeInvokedFact({ interactionId: `op.${i}` }));
        expect(ret).toBeUndefined();
        assertConservation();
      }

      const beforeDrain = ring.stats();
      expect(beforeDrain.observed).toBe(10);
      expect(beforeDrain.buffered).toBe(4);
      expect(beforeDrain.dropped).toBe(6);
      expect(beforeDrain.droppedSinceLastDrain).toBe(6);
      expect(beforeDrain.drained).toBe(0);
      expect(beforeDrain.lagged).toBe(true);

      const partial = ring.drain(2);
      assertConservation();
      expect(partial.facts).toHaveLength(2);
      expect(partial.dropped).toBe(6);
      expect(partial.lagged).toBe(true);
      expect(partial.stats.drained).toBe(2);
      expect(partial.stats.buffered).toBe(2);
      expect(partial.stats.droppedSinceLastDrain).toBe(0);

      const expectedFirstIds = dropPolicy === "drop-newest" ? ["op.0", "op.1"] : ["op.6", "op.7"];
      expect(
        partial.facts.map((f) => (f.kind === "invoked" ? f.header.interactionId : "")),
      ).toEqual(expectedFirstIds);

      const rest = ring.drain();
      assertConservation();
      expect(rest.facts).toHaveLength(2);
      expect(rest.dropped).toBe(0);
      expect(rest.lagged).toBe(false);
      expect(rest.stats.drained).toBe(4);
      expect(rest.stats.buffered).toBe(0);
      expect(rest.stats.dropped).toBe(6);
      expect(rest.stats.lagged).toBe(true);

      ring.reset();
      assertConservation();
      expect(ring.stats()).toEqual({
        capacity: 4,
        observed: 0,
        drained: 0,
        buffered: 0,
        dropped: 0,
        droppedSinceLastDrain: 0,
        droppedByTier: {},
        lagged: false,
      });
    }
  });

  it("rejects invalid capacities and drop policies at construction", () => {
    expect(() => createRingBufferTap({ capacity: 0 })).toThrow(RangeError);
    expect(() => createRingBufferTap({ capacity: -5 })).toThrow(RangeError);
    expect(() => createRingBufferTap({ capacity: 1.5 })).toThrow(RangeError);
    expect(() => createRingBufferTap({ capacity: 4, dropPolicy: "drop-middle" as never })).toThrow(TypeError);
  });
});

describe("Bounded maps and 100k cardinality bomb", () => {
  it("survives a 100k cardinality bomb without exceeding cap or colliding with __overflow__", () => {
    const cap = 64;
    const counters = new BoundedCounterMap(cap);
    const buckets = new BoundedBucketMap<string, { count: number }>(cap, () => ({ count: 0 }));

    // Explicitly insert literal "__overflow__" and "__proto__" keys before filling the map.
    expect(counters.increment("__overflow__", 7)).toBe(true);
    expect(counters.increment("__proto__", 3)).toBe(true);
    buckets.getOrCreate("__overflow__")!.count += 7;
    buckets.getOrCreate("__proto__")!.count += 3;

    const bombCount = 100_000;
    for (let i = 0; i < bombCount; i += 1) {
      const key = `bomb.key.${i}`;
      counters.increment(key);
      const bucket = buckets.getOrCreate(key);
      if (bucket !== undefined) bucket.count += 1;
    }

    expect(counters.size).toBe(cap);
    expect(counters.get("__overflow__")).toBe(7);
    expect(counters.get("__proto__")).toBe(3);
    expect(counters.overflow).toBe(bombCount - (cap - 2));
    expect(counters.total).toBe(bombCount + 10);

    const counterSnap = counters.snapshot();
    expect(counterSnap.size).toBe(cap);
    expect(counterSnap.overflow).toBe(bombCount - (cap - 2));
    expect(counterSnap.entries["__overflow__"]).toBe(7);
    expect(Object.prototype.hasOwnProperty.call(counterSnap.entries, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(counterSnap.entries)).toBe(Object.prototype);

    expect(buckets.size).toBe(cap);
    expect(buckets.get("__overflow__")?.count).toBe(7);
    expect(buckets.overflow).toBe(bombCount - (cap - 2));
  });

  it("bounds aggregator interaction buckets under a 100k distinct-interaction bomb", () => {
    const cap = 32;
    const aggregator = createTelemetryAggregator({
      caps: { maxInteractionsPerTier: cap, maxSessionsPerTier: 16 },
    });

    // Include a literal "__overflow__" interactionId to verify zero collision.
    aggregator.ingest(makeInvokedFact({ interactionId: "__overflow__", trustTier: "trusted" }), "s1");
    for (let i = 0; i < 100_000; i += 1) {
      aggregator.ingest(makeInvokedFact({ interactionId: `op.${i}`, trustTier: "trusted" }), "s1");
    }

    const snap = aggregator.snapshot();
    const tier = snap.tiers.find((t) => t.trustTier === "trusted")!;
    expect(tier.observed).toBe(100_001);
    expect(tier.interactions.length).toBe(cap);
    expect(tier.interactions.some((i) => i.interactionId === "__overflow__")).toBe(true);
    expect(tier.overflow.interactions).toBe(100_001 - cap);
    expect(tier.overflow.total).toBe(100_001 - cap);
  });

  it("tracks LRU recency and explicit eviction counts in BoundedLruMap", () => {
    const lru = new BoundedLruMap<string, number>(2);
    lru.set("a", 1);
    lru.set("b", 2);
    expect(lru.evicted).toBe(0);

    // Touch "a" so "b" becomes least recently used.
    expect(lru.get("a")).toBe(1);
    lru.set("c", 3);
    expect(lru.size).toBe(2);
    expect(lru.evicted).toBe(1);
    expect(lru.has("a")).toBe(true);
    expect(lru.has("b")).toBe(false);
    expect(lru.has("c")).toBe(true);
  });
});

describe("Retry-thrash 3-scalar detector", () => {
  it("detects consecutive identical declared errors and resets on any successful call or read", () => {
    const aggregator = createTelemetryAggregator({ retryThrashThreshold: 3 });

    // 2 errors -> 1 successful read -> 2 errors: MUST NOT trigger retry-thrash.
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.update",
        trustTier: "agent",
        outcome: { kind: "declared-error", code: "CONFLICT" },
      }),
      "sess-1",
    );
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.update",
        trustTier: "agent",
        outcome: { kind: "declared-error", code: "CONFLICT" },
      }),
      "sess-1",
    );
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.read",
        trustTier: "agent",
        outcome: { kind: "returned" },
      }),
      "sess-1",
    );
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.update",
        trustTier: "agent",
        outcome: { kind: "declared-error", code: "CONFLICT" },
      }),
      "sess-1",
    );
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.update",
        trustTier: "agent",
        outcome: { kind: "declared-error", code: "CONFLICT" },
      }),
      "sess-1",
    );

    let report = analyzeBoundaryDebt(aggregator.snapshot());
    expect(report.findings.filter((f) => f.kind === "retry-thrash")).toHaveLength(0);

    // 3rd consecutive identical declared error triggers episode 1, 4th extends it.
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.update",
        trustTier: "agent",
        outcome: { kind: "declared-error", code: "CONFLICT" },
      }),
      "sess-1",
    );
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.update",
        trustTier: "agent",
        outcome: { kind: "declared-error", code: "CONFLICT" },
      }),
      "sess-1",
    );

    // Many consecutive successful reads must NOT emit any read-burst finding (explicitly cut).
    for (let i = 0; i < 50; i += 1) {
      aggregator.ingest(
        makeInvokedFact({
          interactionId: "doc.read",
          trustTier: "agent",
          outcome: { kind: "returned" },
        }),
        "sess-1",
      );
    }

    report = analyzeBoundaryDebt(aggregator.snapshot());
    const thrash = report.findings.filter((f) => f.kind === "retry-thrash");
    expect(thrash).toHaveLength(1);
    expect(thrash[0]).toMatchObject({
      kind: "retry-thrash",
      trustTier: "agent",
      interactionId: "doc.update",
      errorCode: "CONFLICT",
      episodes: 1,
      maxConsecutive: 4,
      totalRepeatedErrors: 4,
    });
    expect(report.findings.some((f) => (f as { kind: string }).kind === "read-burst")).toBe(false);
  });
});

describe("Adversarial poisoning and per-trust-tier isolation", () => {
  it("quarantines 5k untrusted spam events with zero leaks into 200 trusted events", () => {
    const aggregator = createTelemetryAggregator({
      caps: {
        maxInteractionsPerTier: 16,
        maxSeamMissesPerTier: 16,
        maxDenialsPerTier: 16,
        maxSchemaIssuesPerTier: 16,
        maxSessionsPerTier: 8,
      },
    });

    const trustedManifest = makeManifest(DIGEST_B, ["doc.read", "doc.unused"]);
    aggregator.registerOffer({ manifest: trustedManifest, trustTier: "trusted-agent" });

    // 5,000 adversarial untrusted spam events causing heavy overflow & LRU eviction in untrusted tier.
    for (let i = 0; i < 5000; i += 1) {
      if (i % 3 === 0) {
        aggregator.ingest(
          makeMissFact({
            reason: "unknown-interaction",
            trustTier: UNTRUSTED_EXTERNAL_TIER,
            bindingDigest: `sha256:${i.toString(16).padStart(64, "0")}` as Sha256Digest,
          }),
        );
      } else if (i % 3 === 1) {
        aggregator.ingest(
          makeInvokedFact({
            interactionId: `spam.op.${i}`,
            trustTier: UNTRUSTED_EXTERNAL_TIER,
            outcome: { kind: "denied", code: "FORBIDDEN", stage: 1 },
          }),
          `untrusted-sess-${i}`,
        );
      } else {
        aggregator.ingest(
          makeInvokedFact({
            interactionId: `spam.bad.${i}`,
            trustTier: UNTRUSTED_EXTERNAL_TIER,
            certainty: "not-started",
            outcome: {
              kind: "fault",
              cause: "invalid-input",
              invalidInput: { schemaPath: `$.field_${i}`, rule: "type" },
            },
          }),
          `untrusted-sess-${i}`,
        );
      }
    }

    // 200 clean trusted events.
    for (let i = 0; i < 200; i += 1) {
      aggregator.ingest(
        makeInvokedFact({
          interactionId: "doc.read",
          projectionDigest: DIGEST_B,
          trustTier: "trusted-agent",
          outcome: { kind: "returned" },
        }),
        `trusted-sess-${i % 4}`,
      );
    }

    const snap = aggregator.snapshot();
    const untrustedTier = snap.tiers.find((t) => t.trustTier === UNTRUSTED_EXTERNAL_TIER)!;
    const trustedTier = snap.tiers.find((t) => t.trustTier === "trusted-agent")!;

    // Untrusted tier overflowed & evicted, while trusted tier stayed completely untouched.
    expect(untrustedTier.observed).toBe(5000);
    expect(untrustedTier.evicted).toBeGreaterThan(0);
    expect(untrustedTier.overflow.total).toBeGreaterThan(0);
    expect(trustedTier.observed).toBe(200);
    expect(trustedTier.evicted).toBe(0);
    expect(trustedTier.overflow.total).toBe(0);

    // Default debt analysis excludes untrusted-external completely.
    const report = analyzeBoundaryDebt(snap);
    expect(report.completeness).toEqual({
      complete: true,
      observed: 200,
      dropped: 0,
      evicted: 0,
      overflowed: 0,
      includedTrustTiers: ["trusted-agent"],
      excludedUntrustedCount: 5000,
    });
    expect(report.findings.every((f) => f.trustTier === "trusted-agent")).toBe(true);
    expect(report.findings.some((f) => f.kind === "unmet-demand")).toBe(false);
    expect(report.findings.some((f) => f.kind === "schema-friction")).toBe(false);

    const overbroad = report.findings.find(
      (f): f is OverbroadProjectionFinding => f.kind === "overbroad-projection",
    )!;
    expect(overbroad.disposition).toBe("candidate-narrowing");
    expect(overbroad.narrowingCandidates).toEqual(["doc.unused"]);

    // Explicitly opting into untrusted-external includes it and sets excludedUntrustedCount to 0.
    const optedIn = analyzeBoundaryDebt(snap, {
      includeTrustTiers: ["trusted-agent", UNTRUSTED_EXTERNAL_TIER],
    });
    expect(optedIn.completeness.excludedUntrustedCount).toBe(0);
    expect(optedIn.completeness.includedTrustTiers).toEqual(["trusted-agent", UNTRUSTED_EXTERNAL_TIER]);
    expect(optedIn.completeness.observed).toBe(5200);
    expect(optedIn.completeness.complete).toBe(false);
    expect(optedIn.completeness.evicted).toBeGreaterThan(0);
    expect(optedIn.completeness.overflowed).toBeGreaterThan(0);
    const optedInOverbroad = optedIn.findings.find(
      (f): f is OverbroadProjectionFinding => f.kind === "overbroad-projection",
    )!;
    expect(optedInOverbroad.disposition).toBe("indeterminate-under-lag");
    expect("narrowingCandidates" in optedInOverbroad).toBe(false);
  });

  it("downgrades overbroad-projection under bucket overflow and keeps snapshots immutable", () => {
    const aggregator = createTelemetryAggregator({
      caps: { maxInteractionsPerTier: 2 },
    });
    aggregator.registerOffer({
      manifest: makeManifest(DIGEST_B, ["op.0", "op.1", "op.unused"]),
      trustTier: "trusted",
    });

    aggregator.ingest(makeInvokedFact({ interactionId: "op.0", projectionDigest: DIGEST_B, trustTier: "trusted" }), "s1");
    const snapBeforeOverflow = aggregator.snapshot();
    const reportBeforeOverflow = analyzeBoundaryDebt(snapBeforeOverflow);
    expect(reportBeforeOverflow.completeness.complete).toBe(true);

    aggregator.ingest(makeInvokedFact({ interactionId: "op.1", projectionDigest: DIGEST_B, trustTier: "trusted" }), "s1");
    aggregator.ingest(makeInvokedFact({ interactionId: "op.2", projectionDigest: DIGEST_B, trustTier: "trusted" }), "s1");

    // Previous snapshot must remain untouched.
    expect(snapBeforeOverflow.observed).toBe(1);

    const reportAfterOverflow = analyzeBoundaryDebt(aggregator.snapshot());
    expect(reportAfterOverflow.completeness.overflowed).toBe(1);
    expect(reportAfterOverflow.completeness.complete).toBe(false);
    const overbroad = reportAfterOverflow.findings.find(
      (f): f is OverbroadProjectionFinding => f.kind === "overbroad-projection",
    )!;
    expect(overbroad.disposition).toBe("indeterminate-under-lag");
    expect("narrowingCandidates" in overbroad).toBe(false);
  });
});

describe("Conformance vector: tests/conformance/v1/debt-report.json", () => {
  const vector = loadDebtVector();

  it("matches every required top-level, completeness, guardrail field and all 5 finding kinds", () => {
    const aggregator = createTelemetryAggregator({ retryThrashThreshold: 3 });
    const manifest = makeManifest(DIGEST_B, ["doc.read", "doc.write", "doc.unused"]);
    aggregator.registerOffer({ manifest, trustTier: "internal" });

    // 1. reliability-debt + guardrails (realization-failed + unknown certainty)
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.write",
        projectionDigest: DIGEST_B,
        trustTier: "internal",
        certainty: "unknown",
        outcome: { kind: "fault", cause: "realization-failed" },
      }),
      "s-rel",
    );

    // 2. schema-friction (3 identical sanitized schema issues)
    for (let i = 0; i < 3; i += 1) {
      aggregator.ingest(
        makeInvokedFact({
          interactionId: "doc.write",
          projectionDigest: DIGEST_B,
          trustTier: "internal",
          certainty: "not-started",
          outcome: {
            kind: "fault",
            cause: "invalid-input",
            invalidInput: { schemaPath: "$.title", rule: "minLength" },
          },
        }),
        "s-schema",
      );
    }

    // 3. retry-thrash (3 consecutive identical declared errors)
    for (let i = 0; i < 3; i += 1) {
      aggregator.ingest(
        makeInvokedFact({
          interactionId: "doc.write",
          projectionDigest: DIGEST_B,
          trustTier: "internal",
          outcome: { kind: "declared-error", code: "STALE_VERSION" },
        }),
        "s-thrash",
      );
    }

    // 4. unmet-demand (3 seam-miss facts)
    for (let i = 0; i < 3; i += 1) {
      aggregator.ingest(
        makeMissFact({
          projectionDigest: DIGEST_B,
          trustTier: "internal",
          reason: "disallowed-mode",
        }),
      );
    }

    // 5. overbroad-projection ("doc.unused" never invoked; "doc.read" invoked)
    aggregator.ingest(
      makeInvokedFact({
        interactionId: "doc.read",
        projectionDigest: DIGEST_B,
        trustTier: "internal",
        outcome: { kind: "returned" },
      }),
      "s-ok",
    );

    // Authority diff guardrails via real classifyContractDiff + raw verdicts.
    const beforeContract = {
      version: 1 as const,
      id: "doc.write",
      inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false },
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
      reads: ["doc"],
      changes: ["doc"],
    };
    const afterContract = {
      ...beforeContract,
      changes: ["doc", "audit"],
    };
    const diff = classifyContractDiff(beforeContract, afterContract);
    expect(diff.verdict).toBe("footprint-expanded");
    aggregator.recordAuthorityDiff(diff);
    aggregator.recordAuthorityDiff("narrowed");
    aggregator.recordAuthorityDiff("unchanged");

    const report: BoundaryDebtReport = analyzeBoundaryDebt(aggregator.snapshot());

    expect(report.version).toBe(vector.version);
    expect(report.version).toBe(TELEMETRY_SCHEMA_VERSION);
    for (const field of vector.requiredTopLevelFields) {
      expect(Object.prototype.hasOwnProperty.call(report, field)).toBe(true);
    }
    expect("healthScore" in report).toBe(false);
    expect("score" in report).toBe(false);

    for (const field of vector.requiredCompletenessFields) {
      expect(Object.prototype.hasOwnProperty.call(report.completeness, field)).toBe(true);
    }
    for (const field of vector.requiredGuardrailFields) {
      expect(Object.prototype.hasOwnProperty.call(report.guardrails, field)).toBe(true);
    }

    expect(report.guardrails).toEqual({
      unknownCertaintyCount: 1,
      realizationFaultCount: 1,
      authorityWideningCount: 1,
      contractChurnCount: 2,
      authorityByVerdict: {
        unchanged: 1,
        narrowed: 1,
        breaking: 0,
        indeterminate: 0,
        widened: 0,
        "footprint-expanded": 1,
        "mode-escalated": 0,
      },
    });

    const emittedKinds = new Set(report.findings.map((f) => f.kind));
    for (const kind of vector.findingKinds) {
      expect(emittedKinds.has(kind as never)).toBe(true);
    }

    // Snapshot & report must round-trip through JSON identically.
    const snap = aggregator.snapshot();
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  for (const scenario of vector.scenarios) {
    it(`satisfies conformance scenario: ${scenario.name}`, () => {
      const maxSessions =
        scenario.completeness.evicted > 0
          ? scenario.completeness.observed - scenario.completeness.evicted
          : 256;
      const aggregator = createTelemetryAggregator({
        caps: {
          maxSessionsPerTier: maxSessions,
        },
      });
      const manifest = makeManifest(DIGEST_B, ["doc.read", "doc.unused"]);
      aggregator.registerOffer({ manifest, trustTier: "trusted" });

      if (scenario.completeness.dropped > 0) {
        // Trigger real ring-buffer drop matching scenario.completeness.dropped.
        const ring = createRingBufferTap({ capacity: scenario.completeness.observed });
        for (let i = 0; i < scenario.completeness.observed + scenario.completeness.dropped; i += 1) {
          ring.tap(
            makeInvokedFact({
              interactionId: "doc.read",
              projectionDigest: DIGEST_B,
              trustTier: "trusted",
            }),
          );
        }
        const batch = ring.drain();
        expect(batch.facts).toHaveLength(scenario.completeness.observed);
        expect(batch.dropped).toBe(scenario.completeness.dropped);
        aggregator.ingestBatch(batch, "steady-session");
      } else {
        for (let i = 0; i < scenario.completeness.observed; i += 1) {
          const sess =
            scenario.completeness.evicted > 0 ? `unique-session-${i}` : "steady-session";
          aggregator.ingest(
            makeInvokedFact({
              interactionId: "doc.read",
              projectionDigest: DIGEST_B,
              trustTier: "trusted",
            }),
            sess,
          );
        }
      }

      const report = analyzeBoundaryDebt(aggregator.snapshot());
      expect(report.completeness.observed).toBe(scenario.completeness.observed);
      expect(report.completeness.dropped).toBe(scenario.completeness.dropped);
      expect(report.completeness.evicted).toBe(scenario.completeness.evicted);
      expect(report.completeness.overflowed).toBe(scenario.completeness.overflowed);
      expect(report.completeness.complete).toBe(scenario.expectedComplete);

      const overbroad = report.findings.find(
        (f): f is OverbroadProjectionFinding => f.kind === "overbroad-projection",
      );
      expect(overbroad).toBeDefined();
      expect(overbroad!.disposition).toBe(scenario.expectedOverbroadDisposition);
      const hasNarrowingCandidate =
        overbroad!.narrowingCandidates !== undefined && overbroad!.narrowingCandidates.length > 0;
      expect(hasNarrowingCandidate).toBe(scenario.expectedNarrowingCandidatePresent);
      if (!scenario.expectedNarrowingCandidatePresent) {
        expect("narrowingCandidates" in overbroad!).toBe(false);
      }
    });
  }
});

describe("End-to-end integration with real @foxworth/boundary createHost & bindProjection", () => {
  it("wires createRingBufferTap into createHost and bindProjection and produces a full debt report", async () => {
    const definitions = {
      getDoc: defineInteraction({
        id: "doc.get",
        input: b.object({ id: b.string({ minLength: 1 }) }),
        output: b.object({ id: b.string(), title: b.string() }),
        reads: ["doc"],
      }),
      saveDoc: defineInteraction({
        id: "doc.save",
        input: b.object({ id: b.string({ minLength: 1 }), title: b.string({ minLength: 3 }) }),
        output: b.object({ saved: b.boolean() }),
        errors: {
          CONFLICT: b.object({ expectedVersion: b.integer() }),
        },
        reads: ["doc"],
        changes: ["doc"],
      }),
      deleteDoc: defineInteraction({
        id: "doc.delete",
        input: b.object({ id: b.string({ minLength: 1 }) }),
        output: b.object({ deleted: b.boolean() }),
        changes: ["doc"],
      }),
    };

    type Actor = { role: "reader" | "editor"; failHandler?: boolean; forceConflict?: boolean };

    const ring = createRingBufferTap({ capacity: 128 });
    const host = createHost(definitions, {
      installationId: "e2e-telemetry-host",
      realizationVersion: "1.0.0",
      tap: ring.tap,
      tapTiming: "total",
      trustTier: "internal-app",
      handlers: {
        getDoc: ({ id }) => ({ id, title: `Title ${id}` }),
        saveDoc: ({ id }, actor: Actor) => {
          if (actor.failHandler) throw new Error("boom");
          if (actor.forceConflict) {
            throw declaredInteractionError(definitions.saveDoc, "CONFLICT", { expectedVersion: 2 });
          }
          return { saved: id.length > 0 };
        },
        deleteDoc: () => ({ deleted: true }),
      },
      callers: {
        editor: {
          direct: ["getDoc", "saveDoc", "deleteDoc"],
          admit: (actor: Actor) => actor.role === "editor",
          trustTier: "internal-app",
        },
      },
    });

    const aggregator = createTelemetryAggregator({ retryThrashThreshold: 3 });
    // Register offered ProjectionManifest directly (decoupled from CompiledInteractions).
    aggregator.registerOffer({
      manifest: host.projections.editor.manifest,
      trustTier: "internal-app",
      callerName: "editor",
    });

    const editorActor: Actor = { role: "editor" };
    const readerActor: Actor = { role: "reader" };

    // Successful getDoc calls
    await host.callers.editor.getDoc({ id: "d1" }, editorActor);
    await host.callers.editor.getDoc({ id: "d2" }, editorActor);

    // 3 invalid inputs on saveDoc (title too short) -> schema-friction
    for (let i = 0; i < 3; i += 1) {
      await expect(
        host.callers.editor.saveDoc({ id: "d1", title: "x" }, editorActor),
      ).rejects.toThrow();
    }

    // 3 consecutive declared errors -> retry-thrash
    for (let i = 0; i < 3; i += 1) {
      const outcome = await host.tryCallers.editor.saveDoc(
        { id: "d1", title: "Valid Title" },
        { role: "editor", forceConflict: true },
      );
      expect(outcome.kind).toBe("declared-error");
    }

    // 3 denied calls by reader -> unmet-demand
    for (let i = 0; i < 3; i += 1) {
      await expect(
        host.callers.editor.getDoc({ id: "d1" }, readerActor),
      ).rejects.toThrow();
    }

    // 1 handler crash -> reliability-debt + realizationFaultCount + unknownCertaintyCount
    await expect(
      host.callers.editor.saveDoc({ id: "d1", title: "Valid Title" }, { role: "editor", failHandler: true }),
    ).rejects.toThrow();

    // Also wire bindProjection directly with an untrusted tier to verify end-to-end quarantine.
    const compiled = compileInteractions(definitions);
    const impls = implementInteractions(definitions, {
      getDoc: ({ id }) => ({ id, title: `Direct ${id}` }),
      saveDoc: () => ({ saved: true }),
      deleteDoc: () => ({ deleted: true }),
    });
    const { installation } = installInteractions(compiled, {
      installationId: "e2e-direct-bind",
      realizationIds: directRealizationIds(compiled, "1.0.0"),
      implementations: impls,
    });
    const projection = projectInteractions(compiled, {
      getDoc: { interaction: compiled.handles.getDoc, modes: ["direct"] },
    });
    const bound = bindProjection(projection, installation, {
      admit: admitAll,
      tap: ring.tap,
      trustTier: UNTRUSTED_EXTERNAL_TIER,
      callerName: "public-edge",
    });
    expect(bound.status).toBe("bound");
    if (bound.status === "bound") {
      await bound.binding.connect().call(projection.handles.getDoc, { id: "pub-1" });
    }

    // Verify exact ring conservation before and after draining into aggregator.
    const preStats = ring.stats();
    expect(preStats.observed).toBe(preStats.drained + preStats.buffered + preStats.dropped);
    expect(preStats.dropped).toBe(0);

    const batch = ring.drain();
    const postStats = ring.stats();
    expect(postStats.observed).toBe(postStats.drained + postStats.buffered + postStats.dropped);
    expect(postStats.buffered).toBe(0);
    expect(batch.facts).toHaveLength(13);

    aggregator.ingestBatch(batch);
    const report = analyzeBoundaryDebt(aggregator.snapshot());

    expect(report.completeness).toEqual({
      complete: true,
      observed: 12,
      dropped: 0,
      evicted: 0,
      overflowed: 0,
      includedTrustTiers: ["internal-app"],
      excludedUntrustedCount: 1,
    });

    expect(report.guardrails.realizationFaultCount).toBe(1);
    expect(report.guardrails.unknownCertaintyCount).toBe(1);

    expect(report.findings.some((f) => f.kind === "reliability-debt" && f.interactionId === "doc.save")).toBe(true);
    expect(
      report.findings.some(
        (f) =>
          f.kind === "schema-friction" &&
          f.interactionId === "doc.save" &&
          f.schemaPath === "$.title" &&
          f.rule === "minLength" &&
          f.count === 3,
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) =>
          f.kind === "retry-thrash" &&
          f.interactionId === "doc.save" &&
          f.errorCode === "CONFLICT" &&
          f.episodes === 1 &&
          f.maxConsecutive === 3,
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) =>
          f.kind === "unmet-demand" &&
          f.source === "denied" &&
          f.interactionId === "doc.get" &&
          f.count === 3,
      ),
    ).toBe(true);

    const overbroad = report.findings.find(
      (f): f is OverbroadProjectionFinding => f.kind === "overbroad-projection",
    )!;
    expect(overbroad.disposition).toBe("candidate-narrowing");
    expect(overbroad.narrowingCandidates).toEqual(["doc.delete"]);
  });
});

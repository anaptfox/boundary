import { describe, expect, it } from "vitest";
import {
  b,
  compileInteractions,
  defineInteraction,
  dispatchAuditSink,
  emitSeamTap,
  handoffBoundsRule,
  snapshotAuditSink,
  tryToInvocationObservation,
  type SeamFact,
  type SeamIdentityHeader,
} from "@foxworth/boundary";
import { guardUntrustedPayload, HandoffError } from "@foxworth/boundary/handoff";
import {
  createFootprintAccumulator,
  verifyFootprint,
} from "@foxworth/boundary/testing";
import {
  analyzeBoundaryDebt,
  createRingBufferTap,
  createTelemetryAggregator,
  isBoundaryDebtReport,
  UNTRUSTED_EXTERNAL_TIER,
} from "@foxworth/boundary/telemetry";

const DIGEST_A = `sha256:${"a".repeat(64)}` as const;
const DIGEST_B = `sha256:${"b".repeat(64)}` as const;
const DIGEST_C = `sha256:${"c".repeat(64)}` as const;

function makeHeader(trustTier: string, interactionId = "planet.act"): SeamIdentityHeader {
  return Object.freeze({
    bindingDigest: DIGEST_A,
    projectionDigest: DIGEST_B,
    installationId: "planet:local:1",
    installationDigest: DIGEST_C,
    interactionId,
    expectedContractDigest: DIGEST_A,
    actualContractDigest: DIGEST_A,
    mode: "direct" as const,
    realizationId: "r1",
    reads: Object.freeze(["planet"]),
    changes: Object.freeze(["planet"]),
    declaredEffectClass: "direct-mutation" as const,
    trustTier,
  });
}

describe("Planet integration feedback hardening", () => {
  it("isolates ring-buffer drops per trust tier so untrusted floods cannot poison trusted completeness", () => {
    const ring = createRingBufferTap({ capacity: 4, dropPolicy: "drop-newest" });
    const agg = createTelemetryAggregator();
    const compiled = compileInteractions({
      act: defineInteraction({
        id: "planet.act",
        input: b.object({}),
        output: b.object({}),
        reads: ["planet"],
        changes: ["planet"],
      }),
      unused: defineInteraction({
        id: "planet.unused",
        input: b.object({}),
        output: b.object({}),
        reads: ["planet"],
        changes: ["planet"],
      }),
    } as const);
    agg.registerOffer({
      manifest: compiled.projectAll("direct").manifest,
      trustTier: "internal",
    });

    // 4 trusted facts fill the ring buffer cleanly (0 trusted drops)
    const trustedHeader = makeHeader("internal", "planet.act");
    for (let i = 0; i < 4; i += 1) {
      ring.tap({
        kind: "invoked",
        header: trustedHeader,
        certainty: "completed",
        outcome: { kind: "returned" },
      });
    }

    // 25 untrusted spam facts overflow the ring buffer (drop-newest -> attributed to untrusted-external)
    const untrustedHeader = makeHeader(UNTRUSTED_EXTERNAL_TIER, "planet.act");
    for (let i = 0; i < 25; i += 1) {
      ring.tap({
        kind: "invoked",
        header: untrustedHeader,
        certainty: "completed",
        outcome: { kind: "returned" },
      });
    }

    const batch = ring.drain();
    expect(batch.dropped).toBe(25);
    expect(batch.droppedByTier?.[UNTRUSTED_EXTERNAL_TIER]).toBe(25);
    expect(batch.droppedByTier?.internal).toBeUndefined();

    agg.ingestBatch(batch);
    agg.recordAuthorityDiff("mode-escalated");
    const report = analyzeBoundaryDebt(agg.snapshot());

    expect(isBoundaryDebtReport(report)).toBe(true);
    expect(report.completeness.complete).toBe(true);
    expect(report.completeness.dropped).toBe(0);
    expect(report.completeness.quarantinedDropped).toBe(25);
    expect(report.guardrails.authorityByVerdict?.["mode-escalated"]).toBe(1);

    const overbroad = report.findings.find((f) => f.kind === "overbroad-projection");
    expect(overbroad).toBeDefined();
    expect(overbroad?.kind === "overbroad-projection" && overbroad.disposition).toBe("candidate-narrowing");
  });

  it("emits zero-leak HandoffError.sanitizedPath and closed HandoffLimits rule tokens", () => {
    const CANARY = "SECRET_ATTACKER_KEY_777";
    let caught: HandoffError | undefined;
    try {
      guardUntrustedPayload(
        { ok: "fine", [CANARY]: "x".repeat(32) },
        { maxStringLength: 10 },
        { declaredKeys: new Set(["ok"]) },
      );
    } catch (error) {
      caught = error as HandoffError;
    }
    expect(caught).toBeInstanceOf(HandoffError);
    expect(caught?.code).toBe("PAYLOAD_STRING_TOO_LONG");
    expect(caught?.path).toContain(CANARY);
    expect(caught?.sanitizedPath).toBe("$.<additional>");
    expect(caught?.sanitizedPath).not.toContain(CANARY);
    expect(handoffBoundsRule(caught!.code)).toBe("payloadStringTooLong");
  });

  it("supports synchronous emitSeamTap, sync-fast-path dispatchAuditSink, and non-throwing tryToInvocationObservation", () => {
    const seen: SeamFact[] = [];
    const audited: string[] = [];
    const audit = snapshotAuditSink<{ receiptId: string }>({
      when: "all",
      record(_fact, ctx) {
        audited.push(ctx.receiptId);
      },
    });
    const fact: SeamFact = {
      kind: "invoked",
      header: makeHeader("internal"),
      certainty: "completed",
      outcome: { kind: "returned" },
    };

    emitSeamTap((f) => seen.push(f), fact);
    const maybePromise = dispatchAuditSink(audit, fact, { receiptId: "r-sync-1" });
    expect(maybePromise).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(audited).toEqual(["r-sync-1"]);

    expect(tryToInvocationObservation(fact)).toBeDefined();
    expect(
      tryToInvocationObservation({
        kind: "seam-miss",
        bindingDigest: DIGEST_A,
        projectionDigest: DIGEST_B,
        installationId: "planet:local:1",
        reason: "unknown-interaction",
      }),
    ).toBeUndefined();
  });

  it("distinguishes valid early exits from dead-branch over-declarations in verifyFootprint and FootprintAccumulator", () => {
    const contract = {
      id: "planet.transfer",
      reads: ["planet:cell:a", "planet:cell:b"],
      changes: ["planet:cell:a", "planet:cell:b"],
    };

    // Guard-false / pure refusal reads cell:a and writes nothing -> early-exit, NOT over-declared
    const early = verifyFootprint(
      contract,
      {},
      { reads: ["planet:cell:a"], writes: [] },
      { outcome: { kind: "declared-error" } },
    );
    expect(early.status).toBe("early-exit");
    expect(early.earlyExit).toBe(true);
    expect(early.sound).toBe(true);

    // An undeclared write during an early exit is STILL a soundness violation!
    const badEarly = verifyFootprint(
      contract,
      {},
      { reads: ["planet:cell:a"], writes: ["planet:secret"] },
      { outcome: { kind: "declared-error" } },
    );
    expect(badEarly.status).toBe("violation");
    expect(badEarly.sound).toBe(false);

    // Graph/trace accumulator combines multiple runs and proves full coverage -> exact
    const acc = createFootprintAccumulator(contract);
    acc.record({}, { reads: ["planet:cell:a"], writes: [] }, { outcome: { kind: "declared-error" } });
    acc.record({}, { reads: ["planet:cell:a", "planet:cell:b"], writes: ["planet:cell:a", "planet:cell:b"] }, { outcome: { kind: "returned" } });
    const graphReport = acc.report();
    expect(graphReport.status).toBe("exact");
    expect(graphReport.sound).toBe(true);
    expect(graphReport.samples).toBe(2);
    expect(graphReport.earlyExitSamples).toBe(1);
    expect(graphReport.neverExercisedDeclaredChanges).toEqual([]);
  });
});

import {
  TELEMETRY_SCHEMA_VERSION,
  UNTRUSTED_EXTERNAL_TIER,
  type BoundaryDebtReport,
  type DebtCompleteness,
  type DebtFinding,
  type DebtFindingKind,
  type DebtGuardrails,
  type OverbroadProjectionFinding,
  type ReliabilityDebtFinding,
  type RetryThrashFinding,
  type SchemaFrictionFinding,
  type TelemetrySnapshot,
  type TierTelemetrySnapshot,
  type UnmetDemandFinding,
} from "./types";

export interface DebtAnalysisOptions {
  /**
   * Trust tiers to include in analysis. Defaults to all tiers present in the
   * snapshot except `"untrusted-external"` (quarantined by default).
   */
  readonly includeTrustTiers?: readonly string[];
  /** Minimum fault rate (faults / total) for `reliability-debt` findings. Default: 0.05. */
  readonly reliabilityFaultRateThreshold?: number;
  /** Minimum invocation count before rate-based `reliability-debt` triggers. Default: 1. */
  readonly minReliabilityInvocations?: number;
  /** Minimum count for `schema-friction` findings. Default: 3. */
  readonly minSchemaFrictionCount?: number;
  /** Minimum count for `unmet-demand` findings. Default: 3. */
  readonly minUnmetDemandCount?: number;
  /** Minimum cohort observations before complete `overbroad-projection` emits narrowing candidates. Default: 1. */
  readonly minOverbroadCohortObservations?: number;
}

const FINDING_KIND_RANK: Readonly<Record<DebtFindingKind, number>> = {
  "reliability-debt": 0,
  "schema-friction": 1,
  "retry-thrash": 2,
  "unmet-demand": 3,
  "overbroad-projection": 4,
};

function compareLex(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validateNonNegativeInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, received ${String(value)}`);
  }
  return value;
}

function validateRate(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be a finite number in [0, 1], received ${String(value)}`);
  }
  return value;
}

function findingSortKey(finding: DebtFinding): string {
  switch (finding.kind) {
    case "reliability-debt":
      return `${finding.trustTier}\0${finding.projectionDigest}\0${finding.interactionId}`;
    case "schema-friction":
      return `${finding.trustTier}\0${finding.projectionDigest}\0${finding.interactionId}\0${finding.schemaPath}\0${finding.rule}`;
    case "retry-thrash":
      return `${finding.trustTier}\0${finding.projectionDigest}\0${finding.interactionId}\0${finding.errorCode}`;
    case "unmet-demand":
      return `${finding.trustTier}\0${finding.projectionDigest}\0${finding.source}\0${finding.interactionId ?? ""}\0${finding.reason}`;
    case "overbroad-projection":
      return `${finding.trustTier}\0${finding.projectionDigest}`;
  }
}

function selectTiers(
  snapshot: TelemetrySnapshot,
  includeTrustTiers: readonly string[] | undefined,
): {
  included: readonly TierTelemetrySnapshot[];
  includedTrustTiers: readonly string[];
  excludedUntrustedCount: number;
} {
  const explicitSet = includeTrustTiers === undefined ? undefined : new Set(includeTrustTiers);
  const included: TierTelemetrySnapshot[] = [];
  let excludedUntrustedCount = 0;

  for (const tier of snapshot.tiers) {
    const isIncluded =
      explicitSet !== undefined
        ? explicitSet.has(tier.trustTier)
        : tier.trustTier !== UNTRUSTED_EXTERNAL_TIER;
    if (isIncluded) {
      included.push(tier);
    } else if (tier.trustTier === UNTRUSTED_EXTERNAL_TIER) {
      excludedUntrustedCount += tier.observed;
    }
  }

  included.sort((a, b) => compareLex(a.trustTier, b.trustTier));
  const includedTrustTiers = Object.freeze(included.map((tier) => tier.trustTier));
  return { included, includedTrustTiers, excludedUntrustedCount };
}

/**
 * Analyze an immutable `TelemetrySnapshot` into a portable version 1 `BoundaryDebtReport`.
 *
 * Enforces:
 * - Trust-tier quarantine (`"untrusted-external"` excluded by default).
 * - Lag, eviction, and overflow honesty: whenever `dropped > 0`, `evicted > 0`, or
 *   `overflowed > 0`, `completeness.complete` is `false`, `overbroad-projection`
 *   downgrades to `"indeterminate-under-lag"`, and narrowing candidates are withheld.
 * - Raw guardrail counts with no composite health score.
 */
export function analyzeBoundaryDebt(
  snapshot: TelemetrySnapshot,
  options: DebtAnalysisOptions = {},
): BoundaryDebtReport {
  const faultRateThreshold = validateRate(
    options.reliabilityFaultRateThreshold ?? 0.05,
    "reliabilityFaultRateThreshold",
  );
  const minReliabilityInvocations = validateNonNegativeInt(
    options.minReliabilityInvocations ?? 1,
    "minReliabilityInvocations",
  );
  const minSchemaFrictionCount = validateNonNegativeInt(
    options.minSchemaFrictionCount ?? 3,
    "minSchemaFrictionCount",
  );
  const minUnmetDemandCount = validateNonNegativeInt(
    options.minUnmetDemandCount ?? 3,
    "minUnmetDemandCount",
  );
  const minOverbroadCohortObservations = validateNonNegativeInt(
    options.minOverbroadCohortObservations ?? 1,
    "minOverbroadCohortObservations",
  );

  const { included, includedTrustTiers, excludedUntrustedCount } = selectTiers(
    snapshot,
    options.includeTrustTiers,
  );

  let observed = 0;
  let dropped = snapshot.unattributedDropped ?? 0;
  let evicted = 0;
  let overflowed = snapshot.tierOverflow;
  let unknownCertaintyCount = 0;
  let realizationFaultCount = 0;

  for (const tier of included) {
    observed += tier.observed;
    dropped += tier.dropped ?? 0;
    evicted += tier.evicted;
    overflowed += tier.overflow.total;
    unknownCertaintyCount += tier.unknownCertaintyCount;
    realizationFaultCount += tier.realizationFaultCount;
  }

  let quarantinedDropped = 0;
  const includedSet = new Set(includedTrustTiers);
  for (const tier of snapshot.tiers) {
    if (!includedSet.has(tier.trustTier)) {
      quarantinedDropped += tier.dropped ?? 0;
    }
  }
  // Backwards-safe fallback for manually constructed snapshots without per-tier drop attribution.
  if (
    snapshot.unattributedDropped === undefined &&
    dropped === 0 &&
    quarantinedDropped === 0 &&
    snapshot.dropped > 0
  ) {
    dropped = snapshot.dropped;
  }

  const complete = dropped === 0 && evicted === 0 && overflowed === 0;

  const completeness: DebtCompleteness = Object.freeze({
    complete,
    observed,
    dropped,
    ...(quarantinedDropped > 0 ? { quarantinedDropped } : {}),
    evicted,
    overflowed,
    includedTrustTiers,
    excludedUntrustedCount,
  });

  const guardrails: DebtGuardrails = Object.freeze({
    unknownCertaintyCount,
    realizationFaultCount,
    authorityWideningCount: snapshot.authorityDiffs.authorityWideningCount,
    contractChurnCount: snapshot.authorityDiffs.contractChurnCount,
    authorityByVerdict: Object.freeze({ ...snapshot.authorityDiffs.byVerdict }),
  });

  const findings: DebtFinding[] = [];

  for (const tier of included) {
    for (const bucket of tier.interactions) {
      if (bucket.total <= 0) continue;
      const reliabilityFaults = bucket.faults - bucket.invalidInputFaults;
      const faultRate = reliabilityFaults / bucket.total;
      const hasReliabilitySignal =
        bucket.unknownCertainty > 0 ||
        bucket.realizationFaults > 0 ||
        (bucket.total >= minReliabilityInvocations &&
          reliabilityFaults > 0 &&
          faultRate >= faultRateThreshold);
      if (hasReliabilitySignal) {
        const finding: ReliabilityDebtFinding = Object.freeze({
          kind: "reliability-debt",
          trustTier: tier.trustTier,
          projectionDigest: bucket.projectionDigest,
          installationId: bucket.installationId,
          interactionId: bucket.interactionId,
          totalInvocations: bucket.total,
          faultCount: reliabilityFaults,
          realizationFaultCount: bucket.realizationFaults,
          unknownCertaintyCount: bucket.unknownCertainty,
          faultRate,
        });
        findings.push(finding);
      }
    }

    for (const issue of tier.schemaIssues) {
      if (issue.count < minSchemaFrictionCount) continue;
      const finding: SchemaFrictionFinding = Object.freeze({
        kind: "schema-friction",
        trustTier: tier.trustTier,
        projectionDigest: issue.projectionDigest,
        interactionId: issue.interactionId,
        schemaPath: issue.schemaPath,
        rule: issue.rule,
        count: issue.count,
      });
      findings.push(finding);
    }

    for (const thrash of tier.retryThrash) {
      if (thrash.episodes < 1) continue;
      const finding: RetryThrashFinding = Object.freeze({
        kind: "retry-thrash",
        trustTier: tier.trustTier,
        projectionDigest: thrash.projectionDigest,
        interactionId: thrash.interactionId,
        errorCode: thrash.errorCode,
        episodes: thrash.episodes,
        maxConsecutive: thrash.maxConsecutive,
        totalRepeatedErrors: thrash.totalRepeatedErrors,
      });
      findings.push(finding);
    }

    for (const miss of tier.seamMisses) {
      if (miss.count < minUnmetDemandCount) continue;
      const finding: UnmetDemandFinding = Object.freeze({
        kind: "unmet-demand",
        trustTier: tier.trustTier,
        projectionDigest: miss.projectionDigest,
        source: "seam-miss",
        reason: miss.reason,
        bindingDigest: miss.bindingDigest,
        count: miss.count,
      });
      findings.push(finding);
    }

    for (const denial of tier.denials) {
      if (denial.count < minUnmetDemandCount) continue;
      const finding: UnmetDemandFinding = Object.freeze({
        kind: "unmet-demand",
        trustTier: tier.trustTier,
        projectionDigest: denial.projectionDigest,
        source: "denied",
        reason: denial.code,
        interactionId: denial.interactionId,
        count: denial.count,
      });
      findings.push(finding);
    }

    const observedByProjection = new Map<string, Set<string>>();
    for (const bucket of tier.interactions) {
      if (bucket.total <= 0) continue;
      let set = observedByProjection.get(bucket.projectionDigest);
      if (set === undefined) {
        set = new Set<string>();
        observedByProjection.set(bucket.projectionDigest, set);
      }
      set.add(bucket.interactionId);
    }

    for (const offer of tier.offers) {
      const observedSet = observedByProjection.get(offer.projectionDigest);
      const unused: string[] = [];
      for (const offered of offer.interactions) {
        if (!observedSet?.has(offered.interactionId)) {
          unused.push(offered.interactionId);
        }
      }
      if (unused.length === 0) continue;
      if (complete && observed < minOverbroadCohortObservations) continue;
      if (!complete && observed === 0 && dropped === 0 && evicted === 0 && overflowed === 0) continue;

      unused.sort(compareLex);
      const observedCount = offer.interactions.length - unused.length;
      const finding: OverbroadProjectionFinding = complete
        ? Object.freeze({
            kind: "overbroad-projection",
            trustTier: tier.trustTier,
            projectionDigest: offer.projectionDigest,
            disposition: "candidate-narrowing",
            offeredCount: offer.interactions.length,
            observedCount,
            unusedCount: unused.length,
            narrowingCandidates: Object.freeze(unused),
          })
        : Object.freeze({
            kind: "overbroad-projection",
            trustTier: tier.trustTier,
            projectionDigest: offer.projectionDigest,
            disposition: "indeterminate-under-lag",
            offeredCount: offer.interactions.length,
            observedCount,
            unusedCount: unused.length,
          });
      findings.push(finding);
    }
  }

  findings.sort(
    (a, b) =>
      FINDING_KIND_RANK[a.kind] - FINDING_KIND_RANK[b.kind] ||
      compareLex(findingSortKey(a), findingSortKey(b)),
  );

  return Object.freeze({
    version: TELEMETRY_SCHEMA_VERSION,
    completeness,
    guardrails,
    findings: Object.freeze(findings),
  });
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Pure-JS runtime type guard validating the version 1 `BoundaryDebtReport` shape. */
export function isBoundaryDebtReport(value: unknown): value is BoundaryDebtReport {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== TELEMETRY_SCHEMA_VERSION) return false;
  if (!Array.isArray(record.findings)) return false;

  const comp = record.completeness;
  if (comp === null || typeof comp !== "object" || Array.isArray(comp)) return false;
  const c = comp as Record<string, unknown>;
  if (
    typeof c.complete !== "boolean" ||
    !isNonNegSafeInt(c.observed) ||
    !isNonNegSafeInt(c.dropped) ||
    !isNonNegSafeInt(c.evicted) ||
    !isNonNegSafeInt(c.overflowed) ||
    !isNonNegSafeInt(c.excludedUntrustedCount) ||
    !Array.isArray(c.includedTrustTiers) ||
    c.includedTrustTiers.some((t) => typeof t !== "string")
  ) {
    return false;
  }
  if (c.quarantinedDropped !== undefined && !isNonNegSafeInt(c.quarantinedDropped)) {
    return false;
  }

  const guard = record.guardrails;
  if (guard === null || typeof guard !== "object" || Array.isArray(guard)) return false;
  const g = guard as Record<string, unknown>;
  if (
    !isNonNegSafeInt(g.unknownCertaintyCount) ||
    !isNonNegSafeInt(g.realizationFaultCount) ||
    !isNonNegSafeInt(g.authorityWideningCount) ||
    !isNonNegSafeInt(g.contractChurnCount)
  ) {
    return false;
  }

  for (const finding of record.findings) {
    if (finding === null || typeof finding !== "object" || Array.isArray(finding)) return false;
    const kind = (finding as Record<string, unknown>).kind;
    if (typeof kind !== "string" || !Object.hasOwn(FINDING_KIND_RANK, kind)) return false;
  }
  return true;
}

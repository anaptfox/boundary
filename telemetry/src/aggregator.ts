import type {
  InteractionFaultCause,
  InvokedSeamFact,
  SeamFact,
  SeamMissFact,
} from "@foxworth/boundary";
import type {
  AuthorityVerdict,
  ContractAuthorityDiff,
  ModeAuthorityDiff,
  ProjectionAuthorityDiff,
} from "@foxworth/boundary/program";
import { BoundedBucketMap } from "./bounded-map";
import type { RingDrainBatch } from "./ring-buffer";
import {
  compareLex,
  createTierHolder,
  snapshotTier,
  type TierHolder,
} from "./tier-accumulator";
import {
  DEFAULT_TELEMETRY_CAPS,
  DEFAULT_TRUST_TIER,
  TELEMETRY_SCHEMA_VERSION,
  type AuthorityDiffSummary,
  type AuthorityVerdictCounts,
  type SurfaceOffer,
  type TelemetryCaps,
  type TelemetrySnapshot,
} from "./types";

export const DEFAULT_RETRY_THRASH_THRESHOLD = 3;

export type AuthorityDiffInput =
  | AuthorityVerdict
  | Pick<ContractAuthorityDiff, "verdict">
  | Pick<ProjectionAuthorityDiff, "verdict">
  | Pick<ModeAuthorityDiff, "verdict">;

export interface TelemetryAggregatorOptions {
  readonly caps?: Partial<TelemetryCaps>;
  readonly retryThrashThreshold?: number;
  readonly fallbackSessionToBinding?: boolean;
}

export interface TelemetryAggregator {
  readonly caps: TelemetryCaps;
  ingest(fact: SeamFact, sessionId?: string): void;
  ingestBatch(
    batch: RingDrainBatch,
    sessionId?: string | ((fact: InvokedSeamFact) => string | undefined),
  ): void;
  registerOffer(offer: SurfaceOffer): void;
  recordAuthorityDiff(input: AuthorityDiffInput): void;
  recordDropped(count: number, trustTier?: string): void;
  snapshot(): TelemetrySnapshot;
  reset(): void;
}

const AUTHORITY_VERDICTS: readonly AuthorityVerdict[] = [
  "unchanged",
  "narrowed",
  "breaking",
  "indeterminate",
  "widened",
  "footprint-expanded",
  "mode-escalated",
];

const AUTHORITY_VERDICT_SET = new Set<string>(AUTHORITY_VERDICTS);

const WIDENING_VERDICTS = new Set<AuthorityVerdict>([
  "widened",
  "footprint-expanded",
  "mode-escalated",
]);

const REALIZATION_FAULT_CAUSES = new Set<InteractionFaultCause>([
  "realization-failed",
  "invalid-realization-outcome",
  "request-failed",
  "admission-failed",
]);

function normalizeTrustTier(trustTier: string | undefined): string {
  if (trustTier === undefined) return DEFAULT_TRUST_TIER;
  const trimmed = trustTier.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_TRUST_TIER;
}

function resolveCaps(overrides?: Partial<TelemetryCaps>): TelemetryCaps {
  const merged: TelemetryCaps = {
    maxTrustTiers: overrides?.maxTrustTiers ?? DEFAULT_TELEMETRY_CAPS.maxTrustTiers,
    maxInteractionsPerTier: overrides?.maxInteractionsPerTier ?? DEFAULT_TELEMETRY_CAPS.maxInteractionsPerTier,
    maxSchemaIssuesPerTier: overrides?.maxSchemaIssuesPerTier ?? DEFAULT_TELEMETRY_CAPS.maxSchemaIssuesPerTier,
    maxSeamMissesPerTier: overrides?.maxSeamMissesPerTier ?? DEFAULT_TELEMETRY_CAPS.maxSeamMissesPerTier,
    maxDenialsPerTier: overrides?.maxDenialsPerTier ?? DEFAULT_TELEMETRY_CAPS.maxDenialsPerTier,
    maxDeclaredErrorsPerTier: overrides?.maxDeclaredErrorsPerTier ?? DEFAULT_TELEMETRY_CAPS.maxDeclaredErrorsPerTier,
    maxRetryThrashPerTier: overrides?.maxRetryThrashPerTier ?? DEFAULT_TELEMETRY_CAPS.maxRetryThrashPerTier,
    maxSessionsPerTier: overrides?.maxSessionsPerTier ?? DEFAULT_TELEMETRY_CAPS.maxSessionsPerTier,
    maxOffersPerTier: overrides?.maxOffersPerTier ?? DEFAULT_TELEMETRY_CAPS.maxOffersPerTier,
  };
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`telemetry cap "${key}" must be a non-negative safe integer, received ${String(value)}`);
    }
  }
  return Object.freeze(merged);
}

function extractVerdict(input: AuthorityDiffInput): AuthorityVerdict {
  const verdict = typeof input === "string" ? input : input?.verdict;
  if (typeof verdict !== "string" || !AUTHORITY_VERDICT_SET.has(verdict)) {
    throw new TypeError(`expected an AuthorityVerdict or authority diff result, received ${String(verdict)}`);
  }
  return verdict as AuthorityVerdict;
}

function createEmptyVerdictCounts(): Record<AuthorityVerdict, number> {
  return {
    unchanged: 0,
    narrowed: 0,
    breaking: 0,
    indeterminate: 0,
    widened: 0,
    "footprint-expanded": 0,
    "mode-escalated": 0,
  };
}

/**
 * Create a pure, in-memory, per-trust-tier isolated telemetry aggregator.
 *
 * Every trust tier maintains independent bounded maps and LRU session state so
 * an untrusted caller flood cannot evict trusted buckets or sessions.
 */
export function createTelemetryAggregator(
  options: TelemetryAggregatorOptions = {},
): TelemetryAggregator {
  const caps = resolveCaps(options.caps);
  const retryThrashThreshold = options.retryThrashThreshold ?? DEFAULT_RETRY_THRASH_THRESHOLD;
  if (!Number.isSafeInteger(retryThrashThreshold) || retryThrashThreshold < 2) {
    throw new RangeError(
      `retryThrashThreshold must be an integer >= 2, received ${String(retryThrashThreshold)}`,
    );
  }
  const fallbackSessionToBinding = options.fallbackSessionToBinding ?? true;

  let observed = 0;
  let dropped = 0;
  let unattributedDropped = 0;
  let authorityWideningCount = 0;
  let contractChurnCount = 0;
  let verdictCounts = createEmptyVerdictCounts();

  const tiers = new BoundedBucketMap<string, TierHolder>(caps.maxTrustTiers, (tierName) =>
    createTierHolder(tierName, caps),
  );

  const updateRetryThrash = (holder: TierHolder, fact: InvokedSeamFact, sessionId: string | undefined): void => {
    const resolvedSession = sessionId ?? (fallbackSessionToBinding ? fact.header.bindingDigest : undefined);
    if (resolvedSession === undefined) return;
    const state = holder.tier.sessions.getOrCreate(resolvedSession, () => ({
      lastKey: "",
      consecutive: 0,
      recorded: false,
    }));
    if (state === undefined) return;

    if (fact.outcome.kind === "declared-error") {
      const key = JSON.stringify([fact.header.bindingDigest, fact.header.interactionId, fact.outcome.code]);
      if (state.lastKey === key) {
        state.consecutive += 1;
      } else {
        state.lastKey = key;
        state.consecutive = 1;
        state.recorded = false;
      }
      if (state.consecutive >= retryThrashThreshold) {
        const bucket = holder.getRetryThrash(fact, fact.outcome.code);
        if (bucket !== undefined) {
          if (!state.recorded) {
            state.recorded = true;
            bucket.episodes += 1;
            bucket.totalRepeatedErrors += state.consecutive;
          } else {
            bucket.totalRepeatedErrors += 1;
          }
          if (state.consecutive > bucket.maxConsecutive) {
            bucket.maxConsecutive = state.consecutive;
          }
        }
      }
      return;
    }

    // Any successful call/read (or non-declared-error outcome) breaks the consecutive error streak.
    state.lastKey = "";
    state.consecutive = 0;
    state.recorded = false;
  };

  const ingestInvoked = (holder: TierHolder, fact: InvokedSeamFact, sessionId: string | undefined): void => {
    const { tier } = holder;
    tier.observed += 1;
    if (fact.certainty === "unknown") tier.unknownCertaintyCount += 1;

    const bucket = holder.getInteraction(fact);
    if (bucket !== undefined) {
      bucket.total += 1;
      if (fact.certainty === "unknown") bucket.unknownCertainty += 1;
      if (typeof fact.elapsedNs === "number" && Number.isFinite(fact.elapsedNs) && fact.elapsedNs >= 0) {
        bucket.elapsedNsCount += 1;
        bucket.elapsedNsSum += fact.elapsedNs;
        if (fact.elapsedNs > bucket.elapsedNsMax) bucket.elapsedNsMax = fact.elapsedNs;
      }
    }

    const { outcome } = fact;
    if (outcome.kind === "returned") {
      if (bucket !== undefined) bucket.returned += 1;
    } else if (outcome.kind === "proposed") {
      if (bucket !== undefined) bucket.proposed += 1;
    } else if (outcome.kind === "declared-error") {
      if (bucket !== undefined) bucket.declaredErrors += 1;
      const errBucket = holder.getDeclaredError(fact, outcome.code);
      if (errBucket !== undefined) errBucket.count += 1;
    } else if (outcome.kind === "denied") {
      if (bucket !== undefined) bucket.denied += 1;
      const denialBucket = holder.getDenial(fact, outcome.code, outcome.stage);
      if (denialBucket !== undefined) denialBucket.count += 1;
    } else if (outcome.kind === "fault") {
      if (bucket !== undefined) bucket.faults += 1;
      if (REALIZATION_FAULT_CAUSES.has(outcome.cause)) {
        tier.realizationFaultCount += 1;
        if (bucket !== undefined) bucket.realizationFaults += 1;
      }
      if (outcome.cause === "invalid-input") {
        if (bucket !== undefined) bucket.invalidInputFaults += 1;
        if (outcome.invalidInput !== undefined) {
          const issueBucket = holder.getSchemaIssue(
            fact,
            outcome.invalidInput.schemaPath,
            outcome.invalidInput.rule,
          );
          if (issueBucket !== undefined) issueBucket.count += 1;
        }
      }
    }

    updateRetryThrash(holder, fact, sessionId);
  };

  const ingestSeamMiss = (holder: TierHolder, fact: SeamMissFact): void => {
    holder.tier.observed += 1;
    const missBucket = holder.getSeamMiss(fact);
    if (missBucket !== undefined) missBucket.count += 1;
  };

  const ingest = (fact: SeamFact, sessionId?: string): void => {
    observed += 1;
    const tierName = normalizeTrustTier(fact.kind === "invoked" ? fact.header.trustTier : fact.trustTier);
    const holder = tiers.getOrCreate(tierName);
    if (holder === undefined) return;
    if (fact.kind === "invoked") {
      ingestInvoked(holder, fact, sessionId);
    } else {
      ingestSeamMiss(holder, fact);
    }
  };

  const recordDropped = (count: number, trustTier?: string): void => {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError(`dropped count must be a non-negative safe integer, received ${String(count)}`);
    }
    if (count === 0) return;
    dropped += count;
    if (trustTier !== undefined) {
      const holder = tiers.getOrCreate(normalizeTrustTier(trustTier));
      if (holder !== undefined) {
        holder.tier.dropped += count;
      } else {
        unattributedDropped += count;
      }
    } else {
      unattributedDropped += count;
    }
  };

  const ingestBatch = (
    batch: RingDrainBatch,
    sessionId?: string | ((fact: InvokedSeamFact) => string | undefined),
  ): void => {
    if (!Number.isSafeInteger(batch.dropped) || batch.dropped < 0) {
      throw new RangeError(`batch.dropped must be a non-negative safe integer, received ${String(batch.dropped)}`);
    }
    if (batch.droppedByTier !== undefined) {
      let attributed = 0;
      for (const [tier, count] of Object.entries(batch.droppedByTier)) {
        if (!Number.isSafeInteger(count) || count < 0) {
          throw new RangeError(`batch.droppedByTier[${tier}] must be a non-negative safe integer`);
        }
        if (count > 0) {
          recordDropped(count, tier);
          attributed += count;
        }
      }
      if (batch.dropped > attributed) {
        recordDropped(batch.dropped - attributed);
      }
    } else if (batch.dropped > 0) {
      recordDropped(batch.dropped);
    }
    for (const fact of batch.facts) {
      const resolved =
        fact.kind === "invoked"
          ? typeof sessionId === "function"
            ? sessionId(fact)
            : sessionId
          : undefined;
      ingest(fact, resolved);
    }
  };

  const registerOffer = (offer: SurfaceOffer): void => {
    if (offer === null || typeof offer !== "object" || offer.manifest === undefined) {
      throw new TypeError("registerOffer requires a SurfaceOffer with a ProjectionManifest");
    }
    const tierName = normalizeTrustTier(offer.trustTier);
    const holder = tiers.getOrCreate(tierName);
    if (holder === undefined) return;
    const bucket = holder.getOffer(offer);
    if (bucket !== undefined) {
      bucket.offerCount += 1;
      if (offer.callerName !== undefined) bucket.callerName = offer.callerName;
    }
  };

  const recordAuthorityDiff = (input: AuthorityDiffInput): void => {
    const verdict = extractVerdict(input);
    verdictCounts[verdict] += 1;
    if (verdict !== "unchanged") contractChurnCount += 1;
    if (WIDENING_VERDICTS.has(verdict)) authorityWideningCount += 1;
  };

  const snapshot = (): TelemetrySnapshot => {
    const tierSnapshots = [...tiers.values()]
      .map((holder) => snapshotTier(holder.tier))
      .sort((a, b) => compareLex(a.trustTier, b.trustTier));

    const byVerdict: AuthorityVerdictCounts = Object.freeze({ ...verdictCounts });
    const authorityDiffs: AuthorityDiffSummary = Object.freeze({
      authorityWideningCount,
      contractChurnCount,
      byVerdict,
    });

    return Object.freeze({
      version: TELEMETRY_SCHEMA_VERSION,
      caps,
      observed,
      dropped,
      unattributedDropped,
      tierOverflow: tiers.overflow,
      authorityDiffs,
      tiers: Object.freeze(tierSnapshots),
    });
  };

  const reset = (): void => {
    observed = 0;
    dropped = 0;
    unattributedDropped = 0;
    authorityWideningCount = 0;
    contractChurnCount = 0;
    verdictCounts = createEmptyVerdictCounts();
    tiers.clear();
  };

  return Object.freeze({
    caps,
    ingest,
    ingestBatch,
    registerOffer,
    recordAuthorityDiff,
    recordDropped,
    snapshot,
    reset,
  });
}

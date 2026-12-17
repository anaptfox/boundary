import type {
  DeclaredEffectClass,
  InvokedSeamFact,
  SchemaValidationRule,
  SeamMissFact,
  SeamMissReason,
} from "@foxworth/boundary";
import type {
  InstallationId,
  InteractionMode,
  Sha256Digest,
} from "@foxworth/boundary/program";
import { BoundedBucketMap, BoundedLruMap } from "./bounded-map";
import type {
  DeclaredErrorBucketSnapshot,
  DenialBucketSnapshot,
  InteractionBucketSnapshot,
  OfferedInteractionSnapshot,
  OfferedSurfaceSnapshot,
  RetryThrashBucketSnapshot,
  SchemaIssueBucketSnapshot,
  SeamMissBucketSnapshot,
  SurfaceOffer,
  TelemetryCaps,
  TierTelemetrySnapshot,
} from "./types";

export interface MutableInteractionBucket {
  readonly projectionDigest: Sha256Digest;
  readonly installationId: InstallationId;
  readonly interactionId: string;
  readonly mode: InteractionMode;
  readonly declaredEffectClass: DeclaredEffectClass;
  total: number;
  returned: number;
  proposed: number;
  declaredErrors: number;
  denied: number;
  faults: number;
  unknownCertainty: number;
  realizationFaults: number;
  invalidInputFaults: number;
  elapsedNsCount: number;
  elapsedNsSum: number;
  elapsedNsMax: number;
}

export interface MutableSchemaIssueBucket {
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly schemaPath: string;
  readonly rule: SchemaValidationRule;
  count: number;
}

export interface MutableSeamMissBucket {
  readonly projectionDigest: Sha256Digest;
  readonly bindingDigest: Sha256Digest;
  readonly installationId: InstallationId;
  readonly reason: SeamMissReason;
  count: number;
}

export interface MutableDenialBucket {
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly code: string;
  readonly stage: number;
  count: number;
}

export interface MutableDeclaredErrorBucket {
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly code: string;
  count: number;
}

export interface MutableRetryThrashBucket {
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly errorCode: string;
  episodes: number;
  maxConsecutive: number;
  totalRepeatedErrors: number;
}

export interface MutableOfferedSurfaceBucket {
  readonly projectionDigest: Sha256Digest;
  offerCount: number;
  callerName?: string;
  readonly interactions: readonly OfferedInteractionSnapshot[];
}

/** Strict 3-scalar per-session state for consecutive declared-error retry-thrash detection. */
export interface SessionRetryState {
  lastKey: string;
  consecutive: number;
  recorded: boolean;
}

export interface TierAccumulator {
  readonly trustTier: string;
  observed: number;
  dropped: number;
  unknownCertaintyCount: number;
  realizationFaultCount: number;
  readonly interactions: BoundedBucketMap<string, MutableInteractionBucket>;
  readonly schemaIssues: BoundedBucketMap<string, MutableSchemaIssueBucket>;
  readonly seamMisses: BoundedBucketMap<string, MutableSeamMissBucket>;
  readonly denials: BoundedBucketMap<string, MutableDenialBucket>;
  readonly declaredErrors: BoundedBucketMap<string, MutableDeclaredErrorBucket>;
  readonly retryThrash: BoundedBucketMap<string, MutableRetryThrashBucket>;
  readonly sessions: BoundedLruMap<string, SessionRetryState>;
  readonly offers: BoundedBucketMap<string, MutableOfferedSurfaceBucket>;
}

export interface TierHolder {
  readonly tier: TierAccumulator;
  getInteraction(fact: InvokedSeamFact): MutableInteractionBucket | undefined;
  getSchemaIssue(
    fact: InvokedSeamFact,
    schemaPath: string,
    rule: SchemaValidationRule,
  ): MutableSchemaIssueBucket | undefined;
  getSeamMiss(fact: SeamMissFact): MutableSeamMissBucket | undefined;
  getDenial(fact: InvokedSeamFact, code: string, stage: number): MutableDenialBucket | undefined;
  getDeclaredError(fact: InvokedSeamFact, code: string): MutableDeclaredErrorBucket | undefined;
  getRetryThrash(fact: InvokedSeamFact, errorCode: string): MutableRetryThrashBucket | undefined;
  getOffer(offer: SurfaceOffer): MutableOfferedSurfaceBucket | undefined;
}

export function compareLex(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function createTierHolder(trustTier: string, caps: TelemetryCaps): TierHolder {
  let nextInteraction: MutableInteractionBucket | undefined;
  let nextSchemaIssue: MutableSchemaIssueBucket | undefined;
  let nextSeamMiss: MutableSeamMissBucket | undefined;
  let nextDenial: MutableDenialBucket | undefined;
  let nextDeclaredError: MutableDeclaredErrorBucket | undefined;
  let nextRetryThrash: MutableRetryThrashBucket | undefined;
  let nextOffer: MutableOfferedSurfaceBucket | undefined;

  const tier: TierAccumulator = {
    trustTier,
    observed: 0,
    dropped: 0,
    unknownCertaintyCount: 0,
    realizationFaultCount: 0,
    interactions: new BoundedBucketMap<string, MutableInteractionBucket>(
      caps.maxInteractionsPerTier,
      () => nextInteraction!,
    ),
    schemaIssues: new BoundedBucketMap<string, MutableSchemaIssueBucket>(
      caps.maxSchemaIssuesPerTier,
      () => nextSchemaIssue!,
    ),
    seamMisses: new BoundedBucketMap<string, MutableSeamMissBucket>(
      caps.maxSeamMissesPerTier,
      () => nextSeamMiss!,
    ),
    denials: new BoundedBucketMap<string, MutableDenialBucket>(
      caps.maxDenialsPerTier,
      () => nextDenial!,
    ),
    declaredErrors: new BoundedBucketMap<string, MutableDeclaredErrorBucket>(
      caps.maxDeclaredErrorsPerTier,
      () => nextDeclaredError!,
    ),
    retryThrash: new BoundedBucketMap<string, MutableRetryThrashBucket>(
      caps.maxRetryThrashPerTier,
      () => nextRetryThrash!,
    ),
    sessions: new BoundedLruMap<string, SessionRetryState>(caps.maxSessionsPerTier),
    offers: new BoundedBucketMap<string, MutableOfferedSurfaceBucket>(
      caps.maxOffersPerTier,
      () => nextOffer!,
    ),
  };

  return {
    tier,
    getInteraction(fact) {
      const { header } = fact;
      const key = JSON.stringify([header.projectionDigest, header.interactionId]);
      const existing = tier.interactions.get(key);
      if (existing !== undefined) return existing;
      nextInteraction = {
        projectionDigest: header.projectionDigest,
        installationId: header.installationId,
        interactionId: header.interactionId,
        mode: header.mode,
        declaredEffectClass: header.declaredEffectClass,
        total: 0,
        returned: 0,
        proposed: 0,
        declaredErrors: 0,
        denied: 0,
        faults: 0,
        unknownCertainty: 0,
        realizationFaults: 0,
        invalidInputFaults: 0,
        elapsedNsCount: 0,
        elapsedNsSum: 0,
        elapsedNsMax: 0,
      };
      return tier.interactions.getOrCreate(key);
    },
    getSchemaIssue(fact, schemaPath, rule) {
      const { header } = fact;
      const key = JSON.stringify([header.projectionDigest, header.interactionId, schemaPath, rule]);
      const existing = tier.schemaIssues.get(key);
      if (existing !== undefined) return existing;
      nextSchemaIssue = {
        projectionDigest: header.projectionDigest,
        interactionId: header.interactionId,
        schemaPath,
        rule,
        count: 0,
      };
      return tier.schemaIssues.getOrCreate(key);
    },
    getSeamMiss(fact) {
      const key = JSON.stringify([fact.projectionDigest, fact.bindingDigest, fact.reason]);
      const existing = tier.seamMisses.get(key);
      if (existing !== undefined) return existing;
      nextSeamMiss = {
        projectionDigest: fact.projectionDigest,
        bindingDigest: fact.bindingDigest,
        installationId: fact.installationId,
        reason: fact.reason,
        count: 0,
      };
      return tier.seamMisses.getOrCreate(key);
    },
    getDenial(fact, code, stage) {
      const { header } = fact;
      const key = JSON.stringify([header.projectionDigest, header.interactionId, code, stage]);
      const existing = tier.denials.get(key);
      if (existing !== undefined) return existing;
      nextDenial = {
        projectionDigest: header.projectionDigest,
        interactionId: header.interactionId,
        code,
        stage,
        count: 0,
      };
      return tier.denials.getOrCreate(key);
    },
    getDeclaredError(fact, code) {
      const { header } = fact;
      const key = JSON.stringify([header.projectionDigest, header.interactionId, code]);
      const existing = tier.declaredErrors.get(key);
      if (existing !== undefined) return existing;
      nextDeclaredError = {
        projectionDigest: header.projectionDigest,
        interactionId: header.interactionId,
        code,
        count: 0,
      };
      return tier.declaredErrors.getOrCreate(key);
    },
    getRetryThrash(fact, errorCode) {
      const { header } = fact;
      const key = JSON.stringify([header.projectionDigest, header.interactionId, errorCode]);
      const existing = tier.retryThrash.get(key);
      if (existing !== undefined) return existing;
      nextRetryThrash = {
        projectionDigest: header.projectionDigest,
        interactionId: header.interactionId,
        errorCode,
        episodes: 0,
        maxConsecutive: 0,
        totalRepeatedErrors: 0,
      };
      return tier.retryThrash.getOrCreate(key);
    },
    getOffer(offer) {
      const { manifest } = offer;
      const key = manifest.projectionDigest;
      const existing = tier.offers.get(key);
      if (existing !== undefined) return existing;
      const seen = new Set<string>();
      const interactions: OfferedInteractionSnapshot[] = [];
      for (const item of manifest.interactions) {
        if (seen.has(item.interactionId)) continue;
        seen.add(item.interactionId);
        interactions.push(
          Object.freeze({
            interactionId: item.interactionId,
            alias: item.alias,
            modes: Object.freeze([...item.modes]),
          }),
        );
      }
      interactions.sort((a, b) => compareLex(a.interactionId, b.interactionId));
      nextOffer = {
        projectionDigest: manifest.projectionDigest,
        offerCount: 0,
        ...(offer.callerName === undefined ? {} : { callerName: offer.callerName }),
        interactions: Object.freeze(interactions),
      };
      return tier.offers.getOrCreate(key);
    },
  };
}

export function snapshotTier(tier: TierAccumulator): TierTelemetrySnapshot {
  const interactions: InteractionBucketSnapshot[] = [...tier.interactions.values()]
    .map((b) => Object.freeze({ ...b }))
    .sort((a, b) => compareLex(a.projectionDigest, b.projectionDigest) || compareLex(a.interactionId, b.interactionId));

  const schemaIssues: SchemaIssueBucketSnapshot[] = [...tier.schemaIssues.values()]
    .map((b) => Object.freeze({ ...b }))
    .sort(
      (a, b) =>
        compareLex(a.projectionDigest, b.projectionDigest) ||
        compareLex(a.interactionId, b.interactionId) ||
        compareLex(a.schemaPath, b.schemaPath) ||
        compareLex(a.rule, b.rule),
    );

  const seamMisses: SeamMissBucketSnapshot[] = [...tier.seamMisses.values()]
    .map((b) => Object.freeze({ ...b }))
    .sort(
      (a, b) =>
        compareLex(a.projectionDigest, b.projectionDigest) ||
        compareLex(a.bindingDigest, b.bindingDigest) ||
        compareLex(a.reason, b.reason),
    );

  const denials: DenialBucketSnapshot[] = [...tier.denials.values()]
    .map((b) => Object.freeze({ ...b }))
    .sort(
      (a, b) =>
        compareLex(a.projectionDigest, b.projectionDigest) ||
        compareLex(a.interactionId, b.interactionId) ||
        compareLex(a.code, b.code) ||
        a.stage - b.stage,
    );

  const declaredErrors: DeclaredErrorBucketSnapshot[] = [...tier.declaredErrors.values()]
    .map((b) => Object.freeze({ ...b }))
    .sort(
      (a, b) =>
        compareLex(a.projectionDigest, b.projectionDigest) ||
        compareLex(a.interactionId, b.interactionId) ||
        compareLex(a.code, b.code),
    );

  const retryThrash: RetryThrashBucketSnapshot[] = [...tier.retryThrash.values()]
    .map((b) => Object.freeze({ ...b }))
    .sort(
      (a, b) =>
        compareLex(a.projectionDigest, b.projectionDigest) ||
        compareLex(a.interactionId, b.interactionId) ||
        compareLex(a.errorCode, b.errorCode),
    );

  const offers: OfferedSurfaceSnapshot[] = [...tier.offers.values()]
    .map((b) =>
      Object.freeze({
        projectionDigest: b.projectionDigest,
        offerCount: b.offerCount,
        ...(b.callerName === undefined ? {} : { callerName: b.callerName }),
        interactions: Object.freeze(
          b.interactions.map((item) =>
            Object.freeze({
              interactionId: item.interactionId,
              alias: item.alias,
              modes: Object.freeze([...item.modes]),
            }),
          ),
        ),
      }),
    )
    .sort((a, b) => compareLex(a.projectionDigest, b.projectionDigest));

  const overflowTotal =
    tier.interactions.overflow +
    tier.schemaIssues.overflow +
    tier.seamMisses.overflow +
    tier.denials.overflow +
    tier.declaredErrors.overflow +
    tier.retryThrash.overflow +
    tier.offers.overflow;

  return Object.freeze({
    trustTier: tier.trustTier,
    observed: tier.observed,
    dropped: tier.dropped,
    evicted: tier.sessions.evicted,
    overflow: Object.freeze({
      interactions: tier.interactions.overflow,
      schemaIssues: tier.schemaIssues.overflow,
      seamMisses: tier.seamMisses.overflow,
      denials: tier.denials.overflow,
      declaredErrors: tier.declaredErrors.overflow,
      retryThrash: tier.retryThrash.overflow,
      offers: tier.offers.overflow,
      total: overflowTotal,
    }),
    unknownCertaintyCount: tier.unknownCertaintyCount,
    realizationFaultCount: tier.realizationFaultCount,
    activeSessions: tier.sessions.size,
    interactions: Object.freeze(interactions),
    schemaIssues: Object.freeze(schemaIssues),
    seamMisses: Object.freeze(seamMisses),
    denials: Object.freeze(denials),
    declaredErrors: Object.freeze(declaredErrors),
    retryThrash: Object.freeze(retryThrash),
    offers: Object.freeze(offers),
  });
}

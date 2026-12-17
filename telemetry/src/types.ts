import type {
  DeclaredEffectClass,
  SchemaValidationRule,
  SeamMissReason,
} from "@foxworth/boundary";
import type {
  AuthorityVerdict,
  InstallationId,
  InteractionMode,
  ProjectionManifest,
  Sha256Digest,
} from "@foxworth/boundary/program";

/** Schema version for portable `BoundaryDebtReport` JSON artifacts. */
export const TELEMETRY_SCHEMA_VERSION = 1 as const;

/** Canonical trust tier quarantined by default during boundary-debt analysis. */
export const UNTRUSTED_EXTERNAL_TIER = "untrusted-external" as const;

/** Fallback trust tier label used when a `SeamFact` carries no `trustTier`. */
export const DEFAULT_TRUST_TIER = "unspecified" as const;

export interface TelemetryCaps {
  readonly maxTrustTiers: number;
  readonly maxInteractionsPerTier: number;
  readonly maxSchemaIssuesPerTier: number;
  readonly maxSeamMissesPerTier: number;
  readonly maxDenialsPerTier: number;
  readonly maxDeclaredErrorsPerTier: number;
  readonly maxRetryThrashPerTier: number;
  readonly maxSessionsPerTier: number;
  readonly maxOffersPerTier: number;
}

export const DEFAULT_TELEMETRY_CAPS: TelemetryCaps = Object.freeze({
  maxTrustTiers: 32,
  maxInteractionsPerTier: 512,
  maxSchemaIssuesPerTier: 512,
  maxSeamMissesPerTier: 256,
  maxDenialsPerTier: 256,
  maxDeclaredErrorsPerTier: 256,
  maxRetryThrashPerTier: 256,
  maxSessionsPerTier: 256,
  maxOffersPerTier: 128,
});

export interface SurfaceOffer {
  readonly manifest: ProjectionManifest;
  readonly trustTier?: string;
  readonly callerName?: string;
}

export interface OfferedInteractionSnapshot {
  readonly interactionId: string;
  readonly alias: string;
  readonly modes: readonly InteractionMode[];
}

export interface OfferedSurfaceSnapshot {
  readonly projectionDigest: Sha256Digest;
  readonly offerCount: number;
  readonly callerName?: string;
  readonly interactions: readonly OfferedInteractionSnapshot[];
}

export interface InteractionBucketSnapshot {
  readonly projectionDigest: Sha256Digest;
  readonly installationId: InstallationId;
  readonly interactionId: string;
  readonly mode: InteractionMode;
  readonly declaredEffectClass: DeclaredEffectClass;
  readonly total: number;
  readonly returned: number;
  readonly proposed: number;
  readonly declaredErrors: number;
  readonly denied: number;
  readonly faults: number;
  readonly unknownCertainty: number;
  readonly realizationFaults: number;
  readonly invalidInputFaults: number;
  readonly elapsedNsCount: number;
  readonly elapsedNsSum: number;
  readonly elapsedNsMax: number;
}

export interface SchemaIssueBucketSnapshot {
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly schemaPath: string;
  readonly rule: SchemaValidationRule;
  readonly count: number;
}

export interface SeamMissBucketSnapshot {
  readonly projectionDigest: Sha256Digest;
  readonly bindingDigest: Sha256Digest;
  readonly installationId: InstallationId;
  readonly reason: SeamMissReason;
  readonly count: number;
}

export interface DenialBucketSnapshot {
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly code: string;
  readonly stage: number;
  readonly count: number;
}

export interface DeclaredErrorBucketSnapshot {
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly code: string;
  readonly count: number;
}

export interface RetryThrashBucketSnapshot {
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly errorCode: string;
  readonly episodes: number;
  readonly maxConsecutive: number;
  readonly totalRepeatedErrors: number;
}

export interface TierOverflowSnapshot {
  readonly interactions: number;
  readonly schemaIssues: number;
  readonly seamMisses: number;
  readonly denials: number;
  readonly declaredErrors: number;
  readonly retryThrash: number;
  readonly offers: number;
  readonly total: number;
}

export interface TierTelemetrySnapshot {
  readonly trustTier: string;
  readonly observed: number;
  readonly dropped: number;
  readonly evicted: number;
  readonly overflow: TierOverflowSnapshot;
  readonly unknownCertaintyCount: number;
  readonly realizationFaultCount: number;
  readonly activeSessions: number;
  readonly interactions: readonly InteractionBucketSnapshot[];
  readonly schemaIssues: readonly SchemaIssueBucketSnapshot[];
  readonly seamMisses: readonly SeamMissBucketSnapshot[];
  readonly denials: readonly DenialBucketSnapshot[];
  readonly declaredErrors: readonly DeclaredErrorBucketSnapshot[];
  readonly retryThrash: readonly RetryThrashBucketSnapshot[];
  readonly offers: readonly OfferedSurfaceSnapshot[];
}

export type AuthorityVerdictCounts = Readonly<Record<AuthorityVerdict, number>>;

export interface AuthorityDiffSummary {
  readonly authorityWideningCount: number;
  readonly contractChurnCount: number;
  readonly byVerdict: AuthorityVerdictCounts;
}

export interface TelemetrySnapshot {
  readonly version: typeof TELEMETRY_SCHEMA_VERSION;
  readonly caps: TelemetryCaps;
  readonly observed: number;
  readonly dropped: number;
  readonly unattributedDropped: number;
  readonly tierOverflow: number;
  readonly authorityDiffs: AuthorityDiffSummary;
  readonly tiers: readonly TierTelemetrySnapshot[];
}

export type DebtFindingKind =
  | "reliability-debt"
  | "schema-friction"
  | "retry-thrash"
  | "unmet-demand"
  | "overbroad-projection";

export type OverbroadProjectionDisposition =
  | "candidate-narrowing"
  | "indeterminate-under-lag";

export interface ReliabilityDebtFinding {
  readonly kind: "reliability-debt";
  readonly trustTier: string;
  readonly projectionDigest: Sha256Digest;
  readonly installationId: InstallationId;
  readonly interactionId: string;
  readonly totalInvocations: number;
  readonly faultCount: number;
  readonly realizationFaultCount: number;
  readonly unknownCertaintyCount: number;
  readonly faultRate: number;
}

export interface SchemaFrictionFinding {
  readonly kind: "schema-friction";
  readonly trustTier: string;
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly schemaPath: string;
  readonly rule: SchemaValidationRule;
  readonly count: number;
}

export interface RetryThrashFinding {
  readonly kind: "retry-thrash";
  readonly trustTier: string;
  readonly projectionDigest: Sha256Digest;
  readonly interactionId: string;
  readonly errorCode: string;
  readonly episodes: number;
  readonly maxConsecutive: number;
  readonly totalRepeatedErrors: number;
}

export interface UnmetDemandFinding {
  readonly kind: "unmet-demand";
  readonly trustTier: string;
  readonly projectionDigest: Sha256Digest;
  readonly source: "seam-miss" | "denied";
  readonly reason: string;
  readonly interactionId?: string;
  readonly bindingDigest?: Sha256Digest;
  readonly count: number;
}

export interface OverbroadProjectionFinding {
  readonly kind: "overbroad-projection";
  readonly trustTier: string;
  readonly projectionDigest: Sha256Digest;
  readonly disposition: OverbroadProjectionDisposition;
  readonly offeredCount: number;
  readonly observedCount: number;
  readonly unusedCount: number;
  readonly narrowingCandidates?: readonly string[];
}

export type DebtFinding =
  | ReliabilityDebtFinding
  | SchemaFrictionFinding
  | RetryThrashFinding
  | UnmetDemandFinding
  | OverbroadProjectionFinding;

export interface DebtCompleteness {
  readonly complete: boolean;
  readonly observed: number;
  readonly dropped: number;
  readonly quarantinedDropped?: number;
  readonly evicted: number;
  readonly overflowed: number;
  readonly includedTrustTiers: readonly string[];
  readonly excludedUntrustedCount: number;
}

export interface DebtGuardrails {
  readonly unknownCertaintyCount: number;
  readonly realizationFaultCount: number;
  readonly authorityWideningCount: number;
  readonly contractChurnCount: number;
  readonly authorityByVerdict?: AuthorityVerdictCounts;
}

export interface BoundaryDebtReport {
  readonly version: typeof TELEMETRY_SCHEMA_VERSION;
  readonly completeness: DebtCompleteness;
  readonly guardrails: DebtGuardrails;
  readonly findings: readonly DebtFinding[];
}

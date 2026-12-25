/** Pure bounded telemetry and boundary-debt diagnostics for `@foxworth/boundary`. */
export {
  DEFAULT_RING_BUFFER_CAPACITY,
  createRingBufferTap,
  type RingBufferStats,
  type RingBufferTap,
  type RingBufferTapOptions,
  type RingDrainBatch,
  type RingDropPolicy,
} from "./ring-buffer";

export {
  BoundedBucketMap,
  BoundedCounterMap,
  BoundedLruMap,
  type BoundedBucketSnapshot,
  type BoundedCounterSnapshot,
} from "./bounded-map";

export {
  DEFAULT_RETRY_THRASH_THRESHOLD,
  createTelemetryAggregator,
  type AuthorityDiffInput,
  type TelemetryAggregator,
  type TelemetryAggregatorOptions,
} from "./aggregator";

export {
  analyzeBoundaryDebt,
  isBoundaryDebtReport,
  type DebtAnalysisOptions,
} from "./debt-analyzer";

export {
  DEFAULT_TELEMETRY_CAPS,
  DEFAULT_TRUST_TIER,
  TELEMETRY_SCHEMA_VERSION,
  UNTRUSTED_EXTERNAL_TIER,
  type AuthorityDiffSummary,
  type AuthorityVerdictCounts,
  type BoundaryDebtReport,
  type DebtCompleteness,
  type DebtFinding,
  type DebtFindingKind,
  type DebtGuardrails,
  type DeclaredErrorBucketSnapshot,
  type DenialBucketSnapshot,
  type InteractionBucketSnapshot,
  type OfferedInteractionSnapshot,
  type OfferedSurfaceSnapshot,
  type OverbroadProjectionDisposition,
  type OverbroadProjectionFinding,
  type ReliabilityDebtFinding,
  type RetryThrashBucketSnapshot,
  type RetryThrashFinding,
  type SchemaFrictionFinding,
  type SchemaIssueBucketSnapshot,
  type SeamMissBucketSnapshot,
  type SurfaceOffer,
  type TelemetryCaps,
  type TelemetrySnapshot,
  type TierOverflowSnapshot,
  type TierTelemetrySnapshot,
  type UnmetDemandFinding,
} from "./types";

#![doc = "Pure bounded telemetry aggregation and boundary-debt diagnostics for `boundary-core`."]
#![forbid(unsafe_code)]

mod aggregator;
mod bounded_map;
mod debt_analyzer;
mod ring_buffer;

/// Schema version for portable `BoundaryDebtReport` JSON artifacts.
pub const TELEMETRY_SCHEMA_VERSION: u8 = 1;

pub use aggregator::{
    AggregatorLimits, RetryThrashState, SchemaFrictionKey, SeamMissKey, SurfaceOffer,
    TelemetryAggregator, TelemetrySnapshot, TierSnapshot,
};
pub use bounded_map::{BoundedCounterMap, BoundedLruMap, LruIter};
pub use debt_analyzer::{
    BoundaryDebtReport, DebtAnalysisConfig, DebtFinding, NarrowingCandidate, OverbroadDisposition,
    ReportCompleteness, ReportGuardrails, analyze_boundary_debt, analyze_boundary_debt_with_config,
};
pub use ring_buffer::{DEFAULT_RING_CAPACITY, RingBufferStats, RingBufferTap, RingDrainBatch};

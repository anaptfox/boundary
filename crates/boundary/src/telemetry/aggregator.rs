//! Per-trust-tier isolated bounded telemetry aggregator for zero-payload [`OwnedSeamFact`]s.

use std::collections::{BTreeMap, BTreeSet};

use crate::{
    handoff::HandoffFaultCause,
    lifecycle::{
        BindingManifest, InvocationCertainty, OwnedSeamFact, OwnedSeamOutcome, SeamIdentityHeader,
        SeamMissReason, TrustTier,
    },
};
use serde::{Deserialize, Serialize};

use crate::telemetry::{
    bounded_map::{BoundedCounterMap, BoundedLruMap},
    ring_buffer::RingDrainBatch,
};

mod keys;

pub use keys::{RetryThrashState, SchemaFrictionKey, SeamMissKey, SurfaceOffer};
use keys::{fnv1a_miss, fnv1a_surface, invalid_input_rule_token};

/// Bounded cardinality limits enforced independently per trust tier by [`TelemetryAggregator`].
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatorLimits {
    /// Maximum distinct `(projection, interaction, alias, mode)` surfaces tracked per trust tier.
    pub max_surfaces: usize,
    /// Maximum distinct `(interaction, redacted_path, rule)` schema-friction keys tracked per tier.
    pub max_schema_friction_keys: usize,
    /// Maximum distinct `(projection, miss_reason)` seam-miss keys tracked per trust tier.
    pub max_seam_miss_keys: usize,
    /// Maximum concurrent LRU sessions tracked per trust tier for `retry-thrash`.
    pub max_sessions: usize,
    /// Maximum registered surface offers retained for `overbroad-projection` analysis.
    pub max_offers: usize,
}

impl Default for AggregatorLimits {
    fn default() -> Self {
        Self {
            max_surfaces: 1024,
            max_schema_friction_keys: 1024,
            max_seam_miss_keys: 256,
            max_sessions: 1024,
            max_offers: 1024,
        }
    }
}

#[derive(Clone, Debug)]
struct TierBucket {
    observed: u64,
    dropped: u64,
    unknown_certainty_count: u64,
    realization_fault_count: u64,
    invocations: BoundedCounterMap<SurfaceOffer>,
    reliability_faults: BoundedCounterMap<SurfaceOffer>,
    unknown_certainty_by_surface: BoundedCounterMap<SurfaceOffer>,
    schema_friction: BoundedCounterMap<SchemaFrictionKey>,
    seam_misses: BoundedCounterMap<SeamMissKey>,
    sessions: BoundedLruMap<String, RetryThrashState>,
}

impl TierBucket {
    fn new(limits: &AggregatorLimits) -> Self {
        Self {
            observed: 0,
            dropped: 0,
            unknown_certainty_count: 0,
            realization_fault_count: 0,
            invocations: BoundedCounterMap::new(limits.max_surfaces),
            reliability_faults: BoundedCounterMap::new(limits.max_surfaces),
            unknown_certainty_by_surface: BoundedCounterMap::new(limits.max_surfaces),
            schema_friction: BoundedCounterMap::new(limits.max_schema_friction_keys),
            seam_misses: BoundedCounterMap::new(limits.max_seam_miss_keys),
            sessions: BoundedLruMap::new(limits.max_sessions),
        }
    }

    fn ingest_invoked(
        &mut self,
        header: &SeamIdentityHeader,
        certainty: InvocationCertainty,
        outcome: &OwnedSeamOutcome,
        session_id: Option<&str>,
    ) {
        self.observed = self.observed.saturating_add(1);
        let surface = SurfaceOffer::new(
            header.projection_digest().as_str(),
            header.interaction_id().as_str(),
            header.alias(),
            header.mode(),
        );
        let _ = self.invocations.increment(surface.clone());

        let is_unknown = certainty == InvocationCertainty::Unknown;
        if is_unknown {
            self.unknown_certainty_count = self.unknown_certainty_count.saturating_add(1);
            let _ = self.unknown_certainty_by_surface.increment(surface.clone());
        }

        let is_reliability_fault =
            self.record_outcome(header.interaction_id().as_str(), outcome) || is_unknown;
        if is_reliability_fault {
            let _ = self.reliability_faults.increment(surface);
        }

        if let Some(sid) = session_id {
            let key_hash = fnv1a_surface(
                header.projection_digest().as_str(),
                header.interaction_id().as_str(),
                header.alias(),
                header.mode(),
            );
            let is_failure = is_unknown
                || !matches!(
                    outcome,
                    OwnedSeamOutcome::Returned | OwnedSeamOutcome::Proposed
                );
            if let Some(state) = self
                .sessions
                .get_or_insert_with(sid.to_owned(), RetryThrashState::default)
            {
                state.record(key_hash, is_failure);
            }
        }
    }

    fn record_outcome(&mut self, interaction_id: &str, outcome: &OwnedSeamOutcome) -> bool {
        let OwnedSeamOutcome::Fault {
            cause,
            invalid_input,
        } = outcome
        else {
            return false;
        };
        match *cause {
            HandoffFaultCause::InvalidInput | HandoffFaultCause::InvalidInvocation => {
                let (schema_path, rule) = match invalid_input {
                    Some(diag) => (
                        diag.schema_path.clone(),
                        invalid_input_rule_token(diag.rule).to_owned(),
                    ),
                    None => (
                        "$".to_owned(),
                        if *cause == HandoffFaultCause::InvalidInput {
                            "invalid-input".to_owned()
                        } else {
                            "invalid-invocation".to_owned()
                        },
                    ),
                };
                let key = SchemaFrictionKey {
                    interaction_id: interaction_id.to_owned(),
                    schema_path,
                    rule,
                };
                let _ = self.schema_friction.increment(key);
                false
            }
            HandoffFaultCause::RealizationFailed
            | HandoffFaultCause::InvalidRealizationOutcome
            | HandoffFaultCause::RequestFailed => {
                self.realization_fault_count = self.realization_fault_count.saturating_add(1);
                true
            }
            _ => true,
        }
    }

    fn ingest_seam_miss(
        &mut self,
        projection_digest: &str,
        reason: SeamMissReason,
        session_id: Option<&str>,
    ) {
        self.observed = self.observed.saturating_add(1);
        let _ = self.seam_misses.increment(SeamMissKey {
            projection_digest: projection_digest.to_owned(),
            reason,
        });

        if let Some(sid) = session_id {
            let key_hash = fnv1a_miss(projection_digest, reason);
            if let Some(state) = self
                .sessions
                .get_or_insert_with(sid.to_owned(), RetryThrashState::default)
            {
                state.record(key_hash, true);
            }
        }
    }

    fn snapshot(&self) -> TierSnapshot {
        let overflowed = self
            .invocations
            .overflow()
            .saturating_add(self.reliability_faults.overflow())
            .saturating_add(self.unknown_certainty_by_surface.overflow())
            .saturating_add(self.schema_friction.overflow())
            .saturating_add(self.seam_misses.overflow());

        TierSnapshot {
            observed: self.observed,
            dropped: self.dropped,
            evicted: self.sessions.evicted(),
            overflowed,
            invocations_overflowed: self.invocations.overflow(),
            unknown_certainty_count: self.unknown_certainty_count,
            realization_fault_count: self.realization_fault_count,
            invocations: collect_counter_map(&self.invocations),
            reliability_faults: collect_counter_map(&self.reliability_faults),
            unknown_certainty_by_surface: collect_counter_map(&self.unknown_certainty_by_surface),
            schema_friction: collect_counter_map(&self.schema_friction),
            seam_misses: collect_counter_map(&self.seam_misses),
            session_peaks: self
                .sessions
                .iter()
                .map(|(_, state)| state.peak_consecutive_failures)
                .collect(),
        }
    }
}

fn collect_counter_map<K: Clone + Eq + std::hash::Hash + Ord>(
    map: &BoundedCounterMap<K>,
) -> BTreeMap<K, u64> {
    map.iter()
        .map(|(key, count)| (key.clone(), count))
        .collect()
}

/// Deterministic immutable telemetry snapshot for a single [`TrustTier`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct TierSnapshot {
    /// Total seam facts observed in this trust tier.
    pub observed: u64,
    /// Total seam facts dropped upstream attributed to this trust tier.
    pub dropped: u64,
    /// Cumulative LRU session evictions in this trust tier.
    pub evicted: u64,
    /// Cumulative bounded counter-map overflows across all maps in this trust tier.
    pub overflowed: u64,
    /// Overflows specifically on the per-surface invocation counter map.
    pub invocations_overflowed: u64,
    /// Total facts with `InvocationCertainty::Unknown` in this trust tier.
    pub unknown_certainty_count: u64,
    /// Total facts with realization faults in this trust tier.
    pub realization_fault_count: u64,
    /// Per-surface invocation counts in this trust tier.
    pub invocations: BTreeMap<SurfaceOffer, u64>,
    /// Per-surface reliability fault counts in this trust tier.
    pub reliability_faults: BTreeMap<SurfaceOffer, u64>,
    /// Per-surface `InvocationCertainty::Unknown` counts in this trust tier.
    pub unknown_certainty_by_surface: BTreeMap<SurfaceOffer, u64>,
    /// Redacted schema-friction counts in this trust tier.
    pub schema_friction: BTreeMap<SchemaFrictionKey, u64>,
    /// Seam-miss counts in this trust tier.
    pub seam_misses: BTreeMap<SeamMissKey, u64>,
    /// Peak consecutive failure streaks across currently retained LRU sessions (no session IDs).
    pub session_peaks: Vec<u32>,
}

/// Immutable deterministic snapshot exported by [`TelemetryAggregator::snapshot`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct TelemetrySnapshot {
    /// Per-trust-tier isolated telemetry snapshots.
    pub tiers: BTreeMap<TrustTier, TierSnapshot>,
    /// Registered offered surfaces evaluated for `overbroad-projection`.
    pub offers: BTreeSet<SurfaceOffer>,
    /// Number of surface offers dropped because `max_offers` was reached.
    pub offers_overflow: u64,
    /// Cumulative facts dropped before ingestion (e.g., from [`RingDrainBatch::dropped`]).
    pub dropped: u64,
    /// Cumulative upstream drops not attributed to a specific [`TrustTier`].
    pub unattributed_dropped: u64,
    /// Cumulative host-recorded authority-widening guardrail events.
    pub authority_widening_count: u64,
    /// Cumulative host-recorded contract-churn guardrail events.
    pub contract_churn_count: u64,
}

/// Bounded, per-trust-tier isolated aggregator for zero-payload [`OwnedSeamFact`]s.
///
/// Each [`TrustTier`] maintains independent bounded counter maps and session LRU
/// storage so untrusted cardinality or session floods never starve or pollute
/// trusted buckets.
#[derive(Clone, Debug)]
pub struct TelemetryAggregator {
    limits: AggregatorLimits,
    tiers: BTreeMap<TrustTier, TierBucket>,
    offers: BTreeSet<SurfaceOffer>,
    offers_overflow: u64,
    dropped: u64,
    unattributed_dropped: u64,
    authority_widening_count: u64,
    contract_churn_count: u64,
}

impl TelemetryAggregator {
    /// Creates a new aggregator with [`AggregatorLimits::default`].
    #[must_use]
    pub fn new() -> Self {
        Self::with_limits(AggregatorLimits::default())
    }

    /// Creates a new aggregator with explicit per-tier cardinality and LRU limits.
    #[must_use]
    pub fn with_limits(limits: AggregatorLimits) -> Self {
        Self {
            limits,
            tiers: BTreeMap::new(),
            offers: BTreeSet::new(),
            offers_overflow: 0,
            dropped: 0,
            unattributed_dropped: 0,
            authority_widening_count: 0,
            contract_churn_count: 0,
        }
    }

    /// Returns the configured per-tier bounds.
    #[must_use]
    pub const fn limits(&self) -> &AggregatorLimits {
        &self.limits
    }

    /// Registers one offered surface for `overbroad-projection` analysis.
    ///
    /// Returns `true` if registered (or already present), or `false` if rejected
    /// because `limits.max_offers` was reached.
    pub fn register_offer(&mut self, offer: SurfaceOffer) -> bool {
        if self.offers.contains(&offer) {
            return true;
        }
        if self.offers.len() < self.limits.max_offers {
            let _ = self.offers.insert(offer);
            return true;
        }
        self.offers_overflow = self.offers_overflow.saturating_add(1);
        false
    }

    /// Registers every bound interaction in a `boundary` [`BindingManifest`] as an offered surface.
    pub fn register_binding_offers(&mut self, manifest: &BindingManifest) {
        for offer in SurfaceOffer::from_binding_manifest(manifest) {
            let _ = self.register_offer(offer);
        }
    }

    /// Records one host-level authority-widening guardrail event.
    pub fn record_authority_widening(&mut self) {
        self.authority_widening_count = self.authority_widening_count.saturating_add(1);
    }

    /// Records one host-level contract-churn guardrail event.
    pub fn record_contract_churn(&mut self) {
        self.contract_churn_count = self.contract_churn_count.saturating_add(1);
    }

    /// Records facts dropped upstream of this aggregator without tier attribution.
    pub fn record_dropped(&mut self, count: u64) {
        self.dropped = self.dropped.saturating_add(count);
        self.unattributed_dropped = self.unattributed_dropped.saturating_add(count);
    }

    /// Records facts dropped upstream attributed to one [`TrustTier`].
    pub fn record_dropped_for_tier(&mut self, tier: TrustTier, count: u64) {
        if count == 0 {
            return;
        }
        self.dropped = self.dropped.saturating_add(count);
        let limits = self.limits;
        let bucket = self
            .tiers
            .entry(tier)
            .or_insert_with(|| TierBucket::new(&limits));
        bucket.dropped = bucket.dropped.saturating_add(count);
    }

    /// Ingests all facts and per-tier dropped counts from one [`RingDrainBatch`].
    pub fn ingest_batch(&mut self, batch: &RingDrainBatch) {
        let mut attributed: u64 = 0;
        for (&tier, &count) in &batch.dropped_by_tier {
            self.record_dropped_for_tier(tier, count);
            attributed = attributed.saturating_add(count);
        }
        if batch.dropped > attributed {
            self.record_dropped(batch.dropped - attributed);
        }
        for fact in &batch.facts {
            self.ingest(fact, None);
        }
    }

    /// Ingests one zero-payload [`OwnedSeamFact`] into its host-stamped [`TrustTier`] bucket.
    pub fn ingest(&mut self, fact: &OwnedSeamFact, session_id: Option<&str>) {
        let limits = self.limits;
        match fact {
            OwnedSeamFact::Invoked {
                header,
                certainty,
                outcome,
                ..
            } => {
                let bucket = self
                    .tiers
                    .entry(header.trust_tier())
                    .or_insert_with(|| TierBucket::new(&limits));
                bucket.ingest_invoked(header, *certainty, outcome, session_id);
            }
            OwnedSeamFact::SeamMiss {
                projection_digest,
                trust_tier,
                reason,
                ..
            } => {
                let bucket = self
                    .tiers
                    .entry(*trust_tier)
                    .or_insert_with(|| TierBucket::new(&limits));
                bucket.ingest_seam_miss(projection_digest.as_str(), *reason, session_id);
            }
        }
    }

    /// Produces a deterministic immutable [`TelemetrySnapshot`] for debt analysis.
    #[must_use]
    pub fn snapshot(&self) -> TelemetrySnapshot {
        let tiers = self
            .tiers
            .iter()
            .map(|(&tier, bucket)| (tier, bucket.snapshot()))
            .collect();
        TelemetrySnapshot {
            tiers,
            offers: self.offers.clone(),
            offers_overflow: self.offers_overflow,
            dropped: self.dropped,
            unattributed_dropped: self.unattributed_dropped,
            authority_widening_count: self.authority_widening_count,
            contract_churn_count: self.contract_churn_count,
        }
    }
}

impl Default for TelemetryAggregator {
    fn default() -> Self {
        Self::new()
    }
}

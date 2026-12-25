//! Completeness-bounded boundary-debt analysis and portable v1 [`BoundaryDebtReport`].

use std::collections::{BTreeMap, BTreeSet};

use crate::lifecycle::{InteractionMode, SeamMissReason, TrustTier};
use serde::{Deserialize, Serialize};

use crate::telemetry::{
    TELEMETRY_SCHEMA_VERSION,
    aggregator::{SchemaFrictionKey, SeamMissKey, SurfaceOffer, TelemetrySnapshot},
};

/// Configuration for [`analyze_boundary_debt_with_config`].
///
/// Defaults exclude [`TrustTier::Untrusted`] so untrusted traffic cannot poison
/// trusted boundary-debt reports.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebtAnalysisConfig {
    /// Trust tiers included in the analyzed cohort. Defaults to `[Internal, Authenticated]`.
    pub included_trust_tiers: Vec<TrustTier>,
    /// Minimum reliability fault count on a surface to emit `reliability-debt`.
    pub min_reliability_faults: u64,
    /// Minimum invalid-input count on a redacted `(interaction, path, rule)` to emit `schema-friction`.
    pub min_schema_friction_count: u64,
    /// Minimum consecutive failures in a session to trigger `retry-thrash`.
    pub retry_thrash_threshold: u32,
    /// Minimum seam-miss count (`unknown-interaction` / `disallowed-mode`) to emit `unmet-demand`.
    pub min_unmet_demand_count: u64,
    /// Minimum observations (including drops) required before flagging unused offers as `overbroad-projection`.
    pub min_observations_for_overbroad: u64,
}

impl Default for DebtAnalysisConfig {
    fn default() -> Self {
        Self {
            included_trust_tiers: vec![TrustTier::Internal, TrustTier::Authenticated],
            min_reliability_faults: 1,
            min_schema_friction_count: 1,
            retry_thrash_threshold: 3,
            min_unmet_demand_count: 1,
            min_observations_for_overbroad: 1,
        }
    }
}

/// Explicit completeness evidence carried by every portable v1 [`BoundaryDebtReport`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportCompleteness {
    /// `true` only when `dropped == 0 && evicted == 0 && overflowed == 0`.
    pub complete: bool,
    /// Total seam facts observed across `included_trust_tiers`.
    pub observed: u64,
    /// Total seam facts dropped upstream before aggregation (included tiers + unattributed).
    pub dropped: u64,
    /// Upstream drops attributed exclusively to quarantined/excluded trust tiers.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub quarantined_dropped: u64,
    /// Total LRU session entries evicted across `included_trust_tiers`.
    pub evicted: u64,
    /// Total bounded map insertions routed to overflow across `included_trust_tiers` and offers.
    pub overflowed: u64,
    /// Sorted deduplicated list of trust tiers included in this report.
    pub included_trust_tiers: Vec<TrustTier>,
    /// Count of facts observed in untrusted tiers that were excluded from this report.
    pub excluded_untrusted_count: u64,
}

/// Raw guardrail counts carried by every portable v1 [`BoundaryDebtReport`].
///
/// Reports raw counts rather than a composite health score per spec 08.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportGuardrails {
    /// Count of included invocations with `InvocationCertainty::Unknown`.
    pub unknown_certainty_count: u64,
    /// Count of included invocations that failed due to realization faults.
    pub realization_fault_count: u64,
    /// Count of host-recorded authority-widening events.
    pub authority_widening_count: u64,
    /// Count of host-recorded contract-churn events.
    pub contract_churn_count: u64,
}

/// Disposition for an unused offered surface in [`DebtFinding::OverbroadProjection`].
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OverbroadDisposition {
    /// Cohort had zero drops and zero evictions; surface is an actionable narrowing candidate.
    CandidateNarrowing,
    /// Cohort suffered drops or evictions; unused status is indeterminate and narrowing is withheld.
    IndeterminateUnderLag,
}

/// Actionable narrowing candidate attached to [`DebtFinding::OverbroadProjection`]
/// only when telemetry is complete with respect to lag and eviction.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NarrowingCandidate {
    /// Digest of the projection containing the unused surface.
    pub projection_digest: String,
    /// Stable interaction identifier eligible for narrowing.
    pub interaction_id: String,
    /// Caller-facing alias eligible for narrowing.
    pub alias: String,
    /// Execution mode eligible for narrowing.
    pub mode: InteractionMode,
}

/// Discriminated portable boundary-debt finding.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum DebtFinding {
    /// Surface exhibiting realization/admission faults or `unknown` execution certainty.
    #[serde(rename_all = "camelCase")]
    ReliabilityDebt {
        /// Digest of the projection for this surface.
        projection_digest: String,
        /// Stable interaction identifier.
        interaction_id: String,
        /// Caller-facing alias.
        alias: String,
        /// Execution mode.
        mode: InteractionMode,
        /// Total included invocations on this surface.
        invocations: u64,
        /// Total reliability faults (including unknown-certainty invocations) on this surface.
        fault_count: u64,
        /// Count of invocations on this surface with `InvocationCertainty::Unknown`.
        unknown_certainty_count: u64,
    },
    /// Repeated invalid-input rejections aggregated by redacted schema path and closed rule token.
    #[serde(rename_all = "camelCase")]
    SchemaFriction {
        /// Stable interaction identifier experiencing invalid input faults.
        interaction_id: String,
        /// Redacted zero-payload schema path (`$.user.age`, `$.<additional>`, `$.items[*]`).
        schema_path: String,
        /// Closed schema validation rule token.
        rule: String,
        /// Count of invalid-input faults matching this key.
        count: u64,
    },
    /// Sessions repeatedly failing consecutively on the same surface without succeeding.
    #[serde(rename_all = "camelCase")]
    RetryThrash {
        /// Number of retained sessions whose peak consecutive failure streak met or exceeded `threshold`.
        affected_sessions: u64,
        /// Highest consecutive failure streak observed across included sessions.
        peak_consecutive_failures: u32,
        /// Configured consecutive-failure threshold that triggered this finding.
        threshold: u32,
    },
    /// Callers attempting unknown interactions or disallowed modes against a bound projection.
    #[serde(rename_all = "camelCase")]
    UnmetDemand {
        /// Digest of the projection where seam misses occurred.
        projection_digest: String,
        /// Seam miss reason (`unknown-interaction` or `disallowed-mode`).
        reason: SeamMissReason,
        /// Count of seam misses observed in included trust tiers.
        count: u64,
    },
    /// Registered offered surface with zero observed invocations in included trust tiers.
    #[serde(rename_all = "camelCase")]
    OverbroadProjection {
        /// Digest of the projection offering this unused surface.
        projection_digest: String,
        /// Stable interaction identifier offered by the projection.
        interaction_id: String,
        /// Caller-facing alias offered by the projection.
        alias: String,
        /// Execution mode offered by the projection.
        mode: InteractionMode,
        /// Actionability disposition (`candidate-narrowing` or `indeterminate-under-lag`).
        disposition: OverbroadDisposition,
        /// Present only when `disposition == OverbroadDisposition::CandidateNarrowing`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        narrowing_candidate: Option<NarrowingCandidate>,
    },
}

/// Portable version 1 boundary-debt diagnostic report.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryDebtReport {
    /// Portable schema version (always `1`).
    pub version: u8,
    /// Completeness evidence including drops, evictions, overflows, and trust-tier cohorting.
    pub completeness: ReportCompleteness,
    /// Raw guardrail counters (never collapsed into a composite health score).
    pub guardrails: ReportGuardrails,
    /// Deterministic list of boundary-debt findings.
    pub findings: Vec<DebtFinding>,
}

/// Analyzes a [`TelemetrySnapshot`] using [`DebtAnalysisConfig::default`].
///
/// Excludes [`TrustTier::Untrusted`] by default and downgrades any
/// `overbroad-projection` finding to `indeterminate-under-lag` (withholding
/// `narrowingCandidate`) whenever `dropped > 0 || evicted > 0`.
#[must_use]
pub fn analyze_boundary_debt(snapshot: &TelemetrySnapshot) -> BoundaryDebtReport {
    analyze_boundary_debt_with_config(snapshot, &DebtAnalysisConfig::default())
}

/// Analyzes a [`TelemetrySnapshot`] using explicit [`DebtAnalysisConfig`] thresholds and cohort tiers.
#[must_use]
pub fn analyze_boundary_debt_with_config(
    snapshot: &TelemetrySnapshot,
    config: &DebtAnalysisConfig,
) -> BoundaryDebtReport {
    let included_set: BTreeSet<TrustTier> = config.included_trust_tiers.iter().copied().collect();
    let included_trust_tiers: Vec<TrustTier> = included_set.iter().copied().collect();

    let mut observed: u64 = 0;
    let mut dropped: u64 = snapshot.unattributed_dropped;
    let mut quarantined_dropped: u64 = 0;
    let mut evicted: u64 = 0;
    let mut overflowed: u64 = snapshot.offers_overflow;
    let mut excluded_untrusted_count: u64 = 0;
    let mut unknown_certainty_count: u64 = 0;
    let mut realization_fault_count: u64 = 0;

    let mut invocations: BTreeMap<SurfaceOffer, u64> = BTreeMap::new();
    let mut reliability_faults: BTreeMap<SurfaceOffer, u64> = BTreeMap::new();
    let mut unknown_by_surface: BTreeMap<SurfaceOffer, u64> = BTreeMap::new();
    let mut schema_friction: BTreeMap<SchemaFrictionKey, u64> = BTreeMap::new();
    let mut seam_misses: BTreeMap<SeamMissKey, u64> = BTreeMap::new();
    let mut thrashing_sessions: u64 = 0;
    let mut peak_thrash: u32 = 0;

    for (&tier, bucket) in &snapshot.tiers {
        if !included_set.contains(&tier) {
            quarantined_dropped = quarantined_dropped.saturating_add(bucket.dropped);
            if tier.is_untrusted() {
                excluded_untrusted_count = excluded_untrusted_count.saturating_add(bucket.observed);
            }
            continue;
        }
        observed = observed.saturating_add(bucket.observed);
        dropped = dropped.saturating_add(bucket.dropped);
        evicted = evicted.saturating_add(bucket.evicted);
        overflowed = overflowed.saturating_add(bucket.overflowed);
        unknown_certainty_count =
            unknown_certainty_count.saturating_add(bucket.unknown_certainty_count);
        realization_fault_count =
            realization_fault_count.saturating_add(bucket.realization_fault_count);

        merge_counts(&mut invocations, &bucket.invocations);
        merge_counts(&mut reliability_faults, &bucket.reliability_faults);
        merge_counts(
            &mut unknown_by_surface,
            &bucket.unknown_certainty_by_surface,
        );
        merge_counts(&mut schema_friction, &bucket.schema_friction);
        merge_counts(&mut seam_misses, &bucket.seam_misses);

        update_session_peaks(
            &bucket.session_peaks,
            config.retry_thrash_threshold,
            &mut thrashing_sessions,
            &mut peak_thrash,
        );
    }

    if dropped == 0 && quarantined_dropped == 0 && snapshot.dropped > 0 {
        dropped = snapshot.dropped;
    }
    let complete = dropped == 0 && evicted == 0 && overflowed == 0;
    let under_lag_or_eviction = !complete;

    let findings = collect_all_findings(
        snapshot,
        config,
        &invocations,
        &reliability_faults,
        &unknown_by_surface,
        &schema_friction,
        &seam_misses,
        thrashing_sessions,
        peak_thrash,
        observed.saturating_add(dropped),
        under_lag_or_eviction,
    );

    BoundaryDebtReport {
        version: TELEMETRY_SCHEMA_VERSION,
        completeness: ReportCompleteness {
            complete,
            observed,
            dropped,
            quarantined_dropped,
            evicted,
            overflowed,
            included_trust_tiers,
            excluded_untrusted_count,
        },
        guardrails: ReportGuardrails {
            unknown_certainty_count,
            realization_fault_count,
            authority_widening_count: snapshot.authority_widening_count,
            contract_churn_count: snapshot.contract_churn_count,
        },
        findings,
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_all_findings(
    snapshot: &TelemetrySnapshot,
    config: &DebtAnalysisConfig,
    invocations: &BTreeMap<SurfaceOffer, u64>,
    reliability_faults: &BTreeMap<SurfaceOffer, u64>,
    unknown_by_surface: &BTreeMap<SurfaceOffer, u64>,
    schema_friction: &BTreeMap<SchemaFrictionKey, u64>,
    seam_misses: &BTreeMap<SeamMissKey, u64>,
    thrashing_sessions: u64,
    peak_thrash: u32,
    total_accounted: u64,
    under_lag_or_eviction: bool,
) -> Vec<DebtFinding> {
    let mut findings = Vec::new();
    collect_reliability_findings(
        invocations,
        reliability_faults,
        unknown_by_surface,
        config.min_reliability_faults,
        &mut findings,
    );
    collect_schema_friction_findings(
        schema_friction,
        config.min_schema_friction_count,
        &mut findings,
    );
    if thrashing_sessions > 0 {
        findings.push(DebtFinding::RetryThrash {
            affected_sessions: thrashing_sessions,
            peak_consecutive_failures: peak_thrash,
            threshold: config.retry_thrash_threshold,
        });
    }
    collect_unmet_demand_findings(seam_misses, config.min_unmet_demand_count, &mut findings);
    if total_accounted >= config.min_observations_for_overbroad {
        collect_overbroad_findings(
            &snapshot.offers,
            invocations,
            under_lag_or_eviction,
            &mut findings,
        );
    }
    findings
}

fn update_session_peaks(
    peaks: &[u32],
    threshold: u32,
    thrashing_sessions: &mut u64,
    peak_thrash: &mut u32,
) {
    if threshold == 0 {
        return;
    }
    for &peak in peaks {
        if peak >= threshold {
            *thrashing_sessions = thrashing_sessions.saturating_add(1);
            if peak > *peak_thrash {
                *peak_thrash = peak;
            }
        }
    }
}

#[allow(clippy::trivially_copy_pass_by_ref)]
const fn is_zero(value: &u64) -> bool {
    *value == 0
}

fn merge_counts<K: Ord + Clone>(dst: &mut BTreeMap<K, u64>, src: &BTreeMap<K, u64>) {
    for (key, &count) in src {
        let entry = dst.entry(key.clone()).or_insert(0);
        *entry = entry.saturating_add(count);
    }
}

fn collect_reliability_findings(
    invocations: &BTreeMap<SurfaceOffer, u64>,
    reliability_faults: &BTreeMap<SurfaceOffer, u64>,
    unknown_by_surface: &BTreeMap<SurfaceOffer, u64>,
    min_faults: u64,
    findings: &mut Vec<DebtFinding>,
) {
    let min_threshold = min_faults.max(1);
    for (surface, &fault_count) in reliability_faults {
        if fault_count < min_threshold {
            continue;
        }
        let total = invocations.get(surface).copied().unwrap_or(fault_count);
        let unknown = unknown_by_surface.get(surface).copied().unwrap_or(0);
        findings.push(DebtFinding::ReliabilityDebt {
            projection_digest: surface.projection_digest.clone(),
            interaction_id: surface.interaction_id.clone(),
            alias: surface.alias.clone(),
            mode: surface.mode,
            invocations: total,
            fault_count,
            unknown_certainty_count: unknown,
        });
    }
}

fn collect_schema_friction_findings(
    schema_friction: &BTreeMap<SchemaFrictionKey, u64>,
    min_count: u64,
    findings: &mut Vec<DebtFinding>,
) {
    let min_threshold = min_count.max(1);
    for (key, &count) in schema_friction {
        if count < min_threshold {
            continue;
        }
        findings.push(DebtFinding::SchemaFriction {
            interaction_id: key.interaction_id.clone(),
            schema_path: key.schema_path.clone(),
            rule: key.rule.clone(),
            count,
        });
    }
}

fn collect_unmet_demand_findings(
    seam_misses: &BTreeMap<SeamMissKey, u64>,
    min_count: u64,
    findings: &mut Vec<DebtFinding>,
) {
    let min_threshold = min_count.max(1);
    for (key, &count) in seam_misses {
        if count < min_threshold {
            continue;
        }
        if !matches!(
            key.reason,
            SeamMissReason::UnknownInteraction | SeamMissReason::DisallowedMode
        ) {
            continue;
        }
        findings.push(DebtFinding::UnmetDemand {
            projection_digest: key.projection_digest.clone(),
            reason: key.reason,
            count,
        });
    }
}

fn collect_overbroad_findings(
    offers: &BTreeSet<SurfaceOffer>,
    invocations: &BTreeMap<SurfaceOffer, u64>,
    under_lag_or_eviction: bool,
    findings: &mut Vec<DebtFinding>,
) {
    for offer in offers {
        let count = invocations.get(offer).copied().unwrap_or(0);
        if count > 0 {
            continue;
        }
        let (disposition, narrowing_candidate) = if under_lag_or_eviction {
            (OverbroadDisposition::IndeterminateUnderLag, None)
        } else {
            (
                OverbroadDisposition::CandidateNarrowing,
                Some(NarrowingCandidate {
                    projection_digest: offer.projection_digest.clone(),
                    interaction_id: offer.interaction_id.clone(),
                    alias: offer.alias.clone(),
                    mode: offer.mode,
                }),
            )
        };
        findings.push(DebtFinding::OverbroadProjection {
            projection_digest: offer.projection_digest.clone(),
            interaction_id: offer.interaction_id.clone(),
            alias: offer.alias.clone(),
            mode: offer.mode,
            disposition,
            narrowing_candidate,
        });
    }
}

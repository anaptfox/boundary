// Synchronous fixture handlers retain the async authoring form used by hosts.
// unknown_lints keeps this Clippy allowance compatible with the Rust 1.88 floor.
#![allow(unknown_lints, clippy::unused_async_trait_impl)]

//! Conformance, adversarial, conservation, and end-to-end tests for `boundary-telemetry`.

use std::{
    collections::BTreeSet,
    error::Error,
    future::Future,
    pin::pin,
    sync::Arc,
    task::{Context, Poll, Waker},
    thread,
    time::Duration,
};

use boundary_core::{
    ChangeFootprint, ChangesState, Handler, Interaction, NoError, PortableSchema, ReadFootprint,
    ReadOnly, StaticInteractionId, WireCodec, WireError,
    handoff::HandoffFaultCause,
    interaction_id,
    lifecycle::{
        BindResult, Bound, CoordinatedInvocation, CoordinationFuture, InstallationId,
        InvalidInputRule, InvocationCertainty, InvocationContinuation, InvocationCoordinator,
        OwnedInvalidInputDiag, OwnedSeamFact, OwnedSeamOutcome, ProjectionHandle, ProjectionModes,
        RealizationId, RequestError, SeamFact, SeamIdentityHeader, SeamMissReason, SeamOutcome,
        SeamTap, TrustTier, admit_all, bind, compile_interaction, coordinate_binding,
        direct_realization, install, project, select,
    },
};
use boundary_telemetry::{
    AggregatorLimits, BoundaryDebtReport, BoundedCounterMap, BoundedLruMap, DebtAnalysisConfig,
    DebtFinding, OverbroadDisposition, RetryThrashState, RingBufferTap, RingDrainBatch,
    TELEMETRY_SCHEMA_VERSION, TelemetryAggregator, analyze_boundary_debt,
    analyze_boundary_debt_with_config,
};
use serde_json::{Value, json};

const DEBT_REPORT_VECTOR_JSON: &str =
    include_str!("../../../tests/conformance/v1/debt-report.json");

type TestResult = Result<(), Box<dyn Error>>;

fn block_on_ready<F: Future>(future: F) -> Result<F::Output, String> {
    let mut future = pin!(future);
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    match future.as_mut().poll(&mut cx) {
        Poll::Ready(output) => Ok(output),
        Poll::Pending => Err("test future unexpectedly returned Poll::Pending".to_owned()),
    }
}

#[derive(Clone, Debug)]
struct TextCodec;

impl WireCodec<String> for TextCodec {
    fn schema() -> Result<PortableSchema, WireError> {
        PortableSchema::from_value(json!({ "type": "string" }))
            .map_err(|error| WireError::Schema(error.to_string()))
    }

    fn encode(value: &String) -> Result<Value, WireError> {
        Ok(Value::String(value.clone()))
    }

    fn decode(value: Value) -> Result<String, WireError> {
        match value {
            Value::String(text) => Ok(text),
            _ => Err(WireError::Decode("expected string".to_owned())),
        }
    }
}

#[derive(Clone, Debug)]
struct DocInput {
    id: String,
}

struct DocInputCodec;

impl WireCodec<DocInput> for DocInputCodec {
    fn schema() -> Result<PortableSchema, WireError> {
        PortableSchema::from_value(json!({
            "type": "object",
            "properties": { "id": { "type": "string", "minLength": 1 } },
            "required": ["id"],
            "additionalProperties": false
        }))
        .map_err(|error| WireError::Schema(error.to_string()))
    }

    fn encode(value: &DocInput) -> Result<Value, WireError> {
        if value.id.is_empty() {
            return Err(WireError::Encode("id must be non-empty".to_owned()));
        }
        Ok(json!({ "id": value.id }))
    }

    fn decode(value: Value) -> Result<DocInput, WireError> {
        let Value::Object(mut map) = value else {
            return Err(WireError::Decode("expected object".to_owned()));
        };
        let Some(Value::String(id)) = map.remove("id") else {
            return Err(WireError::Decode("missing id".to_owned()));
        };
        if id.is_empty() || !map.is_empty() {
            return Err(WireError::Decode("invalid id".to_owned()));
        }
        Ok(DocInput { id })
    }
}

impl Interaction for DocInput {
    const ID: StaticInteractionId = interaction_id!("docs.read");
    type Output = String;
    type Error = NoError;
    type Effect = ReadOnly;
    type InputCodec = DocInputCodec;
    type OutputCodec = TextCodec;
    type ErrorCodec = NoError;

    fn footprint() -> ReadFootprint {
        ReadFootprint::new(&["document"])
    }
}

#[derive(Clone, Debug)]
struct WriteDoc {
    id: String,
}

struct WriteDocCodec;

impl WireCodec<WriteDoc> for WriteDocCodec {
    fn schema() -> Result<PortableSchema, WireError> {
        DocInputCodec::schema()
    }

    fn encode(value: &WriteDoc) -> Result<Value, WireError> {
        Ok(json!({ "id": value.id }))
    }

    fn decode(value: Value) -> Result<WriteDoc, WireError> {
        DocInputCodec::decode(value).map(|doc| WriteDoc { id: doc.id })
    }
}

impl Interaction for WriteDoc {
    const ID: StaticInteractionId = interaction_id!("docs.write");
    type Output = String;
    type Error = NoError;
    type Effect = ChangesState;
    type InputCodec = WriteDocCodec;
    type OutputCodec = TextCodec;
    type ErrorCodec = NoError;

    fn footprint() -> ChangeFootprint {
        ChangeFootprint::new(&["document"], &["document"])
    }
}

struct ReadHandler;

impl Handler<DocInput, ()> for ReadHandler {
    async fn handle(&self, _ctx: &(), input: DocInput) -> Result<String, NoError> {
        Ok(format!("read:{}", input.id))
    }
}

struct WriteHandler;

impl Handler<WriteDoc, ()> for WriteHandler {
    async fn handle(&self, _ctx: &(), input: WriteDoc) -> Result<String, NoError> {
        Ok(format!("wrote:{}", input.id))
    }
}

struct FixtureHeaders {
    bound: Bound<(), boundary_core::lifecycle::AdmitAll>,
    read_handle: ProjectionHandle<DocInput>,
    read_internal: Arc<SeamIdentityHeader>,
    read_untrusted: Arc<SeamIdentityHeader>,
    write_untrusted: Arc<SeamIdentityHeader>,
}

fn build_fixture() -> Result<FixtureHeaders, Box<dyn Error>> {
    let read_compiled = compile_interaction::<DocInput>()?;
    let write_compiled = compile_interaction::<WriteDoc>()?;

    let installed = install(
        InstallationId::new("inst-telemetry")?,
        [
            direct_realization(
                &read_compiled,
                RealizationId::new("real-read")?,
                ReadHandler,
            ),
            direct_realization(
                &write_compiled,
                RealizationId::new("real-write")?,
                WriteHandler,
            ),
        ],
    )?;

    let projection = project([
        select("readDoc", &read_compiled, ProjectionModes::Direct)?,
        select("writeDoc", &write_compiled, ProjectionModes::Direct)?,
    ])?;

    let BindResult::Bound(bound) = bind(&projection, &installed.installation, admit_all()) else {
        return Err("expected fixture binding to succeed".into());
    };
    let read_handle = projection.handles().get("readDoc", &read_compiled)?;
    let manifest = bound.binding.manifest();
    let read_bound = manifest
        .interactions()
        .iter()
        .find(|entry| entry.alias() == "readDoc")
        .ok_or("missing readDoc bound interaction")?;
    let write_bound = manifest
        .interactions()
        .iter()
        .find(|entry| entry.alias() == "writeDoc")
        .ok_or("missing writeDoc bound interaction")?;

    let read_internal = Arc::new(SeamIdentityHeader::from_bound(
        manifest,
        read_bound,
        TrustTier::Internal,
        Some("internal-app".to_owned()),
    )?);
    let read_untrusted = Arc::new(SeamIdentityHeader::from_bound(
        manifest,
        read_bound,
        TrustTier::Untrusted,
        Some("public-edge".to_owned()),
    )?);
    let write_untrusted = Arc::new(SeamIdentityHeader::from_bound(
        manifest,
        write_bound,
        TrustTier::Untrusted,
        Some("public-edge".to_owned()),
    )?);

    Ok(FixtureHeaders {
        bound: *bound,
        read_handle,
        read_internal,
        read_untrusted,
        write_untrusted,
    })
}

fn invoked_fact(
    header: &Arc<SeamIdentityHeader>,
    certainty: InvocationCertainty,
    outcome: OwnedSeamOutcome,
) -> OwnedSeamFact {
    OwnedSeamFact::Invoked {
        header: Arc::clone(header),
        certainty,
        outcome,
        elapsed: Some(Duration::from_micros(42)),
        wire_input_bytes: Some(32),
        wire_output_bytes: Some(16),
    }
}

fn seam_miss_fact(
    header: &SeamIdentityHeader,
    trust_tier: TrustTier,
    reason: SeamMissReason,
) -> OwnedSeamFact {
    OwnedSeamFact::SeamMiss {
        binding_digest: header.binding_digest().clone(),
        projection_digest: header.projection_digest().clone(),
        installation_id: header.installation_id().clone(),
        trust_tier,
        caller_name: header.caller_name().map(str::to_owned),
        reason,
        elapsed: Some(Duration::from_micros(5)),
    }
}

#[test]
fn conformance_debt_report_json_fields_and_finding_kinds() -> TestResult {
    let vector: Value = serde_json::from_str(DEBT_REPORT_VECTOR_JSON)?;
    let fixture = build_fixture()?;

    let mut agg = TelemetryAggregator::new();
    agg.register_binding_offers(fixture.bound.binding.manifest());
    agg.record_authority_widening();
    agg.record_contract_churn();

    agg.ingest(
        &invoked_fact(
            &fixture.read_internal,
            InvocationCertainty::Unknown,
            OwnedSeamOutcome::Fault {
                cause: HandoffFaultCause::RealizationFailed,
                invalid_input: None,
            },
        ),
        Some("sess-1"),
    );
    for _ in 0..2 {
        agg.ingest(
            &invoked_fact(
                &fixture.read_internal,
                InvocationCertainty::NotStarted,
                OwnedSeamOutcome::Fault {
                    cause: HandoffFaultCause::InvalidInput,
                    invalid_input: Some(OwnedInvalidInputDiag {
                        schema_path: "$.id".to_owned(),
                        rule: InvalidInputRule::Required,
                    }),
                },
            ),
            Some("sess-1"),
        );
    }
    agg.ingest(
        &seam_miss_fact(
            &fixture.read_internal,
            TrustTier::Internal,
            SeamMissReason::UnknownInteraction,
        ),
        None,
    );
    agg.ingest(
        &invoked_fact(
            &fixture.read_untrusted,
            InvocationCertainty::Completed,
            OwnedSeamOutcome::Returned,
        ),
        None,
    );

    let report = analyze_boundary_debt(&agg.snapshot());
    let json = serde_json::to_value(&report)?;
    let obj = json.as_object().ok_or("report must serialize as object")?;

    assert_eq!(json["version"], vector["version"]);
    assert_eq!(report.version, TELEMETRY_SCHEMA_VERSION);
    assert!(!obj.contains_key("healthScore"));
    assert!(!obj.contains_key("score"));

    assert_required_keys(obj, &vector["requiredTopLevelFields"], "top-level")?;
    let completeness = obj["completeness"]
        .as_object()
        .ok_or("completeness must be an object")?;
    assert_required_keys(
        completeness,
        &vector["requiredCompletenessFields"],
        "completeness",
    )?;
    assert_eq!(completeness["excludedUntrustedCount"], json!(1));
    assert_eq!(
        completeness["includedTrustTiers"],
        json!(["internal", "authenticated"])
    );

    let guardrails = obj["guardrails"]
        .as_object()
        .ok_or("guardrails must be an object")?;
    assert_required_keys(guardrails, &vector["requiredGuardrailFields"], "guardrails")?;
    assert_eq!(guardrails["unknownCertaintyCount"], json!(1));
    assert_eq!(guardrails["realizationFaultCount"], json!(1));
    assert_eq!(guardrails["authorityWideningCount"], json!(1));
    assert_eq!(guardrails["contractChurnCount"], json!(1));

    let emitted_kinds: BTreeSet<&str> = obj["findings"]
        .as_array()
        .ok_or("findings must be an array")?
        .iter()
        .filter_map(|item| item.get("kind").and_then(Value::as_str))
        .collect();
    for kind in vector["findingKinds"]
        .as_array()
        .ok_or("missing findingKinds")?
    {
        let token = kind.as_str().ok_or("non-string finding kind")?;
        assert!(
            emitted_kinds.contains(token),
            "missing expected finding kind `{token}`; emitted: {emitted_kinds:?}"
        );
    }

    let decoded: BoundaryDebtReport = serde_json::from_value(json)?;
    assert_eq!(decoded, report);
    Ok(())
}

fn assert_required_keys(
    obj: &serde_json::Map<String, Value>,
    expected: &Value,
    section: &str,
) -> TestResult {
    for field in expected.as_array().ok_or("expected JSON array of keys")? {
        let key = field.as_str().ok_or("non-string field name")?;
        assert!(obj.contains_key(key), "missing {section} field `{key}`");
    }
    Ok(())
}

#[test]
fn conformance_debt_report_scenarios_lag_and_eviction_honesty() -> TestResult {
    let vector: Value = serde_json::from_str(DEBT_REPORT_VECTOR_JSON)?;
    let fixture = build_fixture()?;

    for scenario in vector["scenarios"]
        .as_array()
        .ok_or("missing scenarios array")?
    {
        let name = scenario["name"].as_str().ok_or("missing scenario name")?;
        let obs = scenario["completeness"]["observed"]
            .as_u64()
            .ok_or("missing observed")?;
        let dropped = scenario["completeness"]["dropped"]
            .as_u64()
            .ok_or("missing dropped")?;
        let evicted = scenario["completeness"]["evicted"]
            .as_u64()
            .ok_or("missing evicted")?;
        let expected_complete = scenario["expectedComplete"]
            .as_bool()
            .ok_or("missing expectedComplete")?;
        let expected_disposition = scenario["expectedOverbroadDisposition"]
            .as_str()
            .ok_or("missing expectedOverbroadDisposition")?;
        let expected_candidate = scenario["expectedNarrowingCandidatePresent"]
            .as_bool()
            .ok_or("missing expectedNarrowingCandidatePresent")?;

        let max_sessions = if evicted > 0 { 10 } else { 1024 };
        let mut scenario_agg = TelemetryAggregator::with_limits(AggregatorLimits {
            max_sessions,
            ..AggregatorLimits::default()
        });
        scenario_agg.register_binding_offers(fixture.bound.binding.manifest());
        if dropped > 0 {
            scenario_agg.record_dropped(dropped);
        }

        let distinct_sessions = if evicted > 0 {
            u64::try_from(max_sessions).unwrap_or(10) + evicted
        } else {
            1
        };
        for idx in 0..obs {
            let sid = format!("s-{}", idx.min(distinct_sessions - 1));
            scenario_agg.ingest(
                &invoked_fact(
                    &fixture.read_internal,
                    InvocationCertainty::Completed,
                    OwnedSeamOutcome::Returned,
                ),
                Some(&sid),
            );
        }

        let scenario_report = analyze_boundary_debt(&scenario_agg.snapshot());
        let scenario_json = serde_json::to_value(&scenario_report)?;

        assert_eq!(scenario_report.completeness.observed, obs, "{name}");
        assert_eq!(scenario_report.completeness.dropped, dropped, "{name}");
        assert_eq!(scenario_report.completeness.evicted, evicted, "{name}");
        assert_eq!(
            scenario_report.completeness.complete, expected_complete,
            "{name}"
        );

        let overbroad_json = scenario_json["findings"]
            .as_array()
            .ok_or("findings array missing")?
            .iter()
            .find(|item| item.get("kind") == Some(&json!("overbroad-projection")))
            .ok_or("expected overbroad-projection finding for unused writeDoc")?;
        assert_eq!(
            overbroad_json["disposition"],
            json!(expected_disposition),
            "{name}"
        );
        assert_eq!(
            overbroad_json.get("narrowingCandidate").is_some(),
            expected_candidate,
            "{name}"
        );
    }

    Ok(())
}

#[test]
fn cardinality_bomb_50k_unique_keys_bounded_with_dedicated_overflow() -> TestResult {
    let cap = 64;
    let total_keys = 50_000_usize;
    let mut counter: BoundedCounterMap<String> = BoundedCounterMap::new(cap);
    for idx in 0..total_keys {
        let key = format!("unknown-key-{idx}");
        let tracked = counter.increment_ref(&key);
        assert_eq!(tracked, idx < cap);
    }

    assert_eq!(counter.len(), cap);
    assert!(counter.len() <= counter.cap());
    assert_eq!(counter.overflow(), u64::try_from(total_keys - cap)?);
    assert_eq!(counter.total(), u64::try_from(total_keys)?);
    assert!(!counter.contains_key("__overflow__"));

    // Also verify 50k unique schema paths inside TelemetryAggregator
    let fixture = build_fixture()?;
    let schema_cap = 32;
    let mut agg = TelemetryAggregator::with_limits(AggregatorLimits {
        max_schema_friction_keys: schema_cap,
        ..AggregatorLimits::default()
    });
    for idx in 0..total_keys {
        agg.ingest(
            &invoked_fact(
                &fixture.read_internal,
                InvocationCertainty::NotStarted,
                OwnedSeamOutcome::Fault {
                    cause: HandoffFaultCause::InvalidInput,
                    invalid_input: Some(OwnedInvalidInputDiag {
                        schema_path: format!("$.dyn_{idx}"),
                        rule: InvalidInputRule::AdditionalProperties,
                    }),
                },
            ),
            None,
        );
    }

    let snapshot = agg.snapshot();
    let internal = snapshot
        .tiers
        .get(&TrustTier::Internal)
        .ok_or("missing internal tier snapshot")?;
    assert_eq!(internal.schema_friction.len(), schema_cap);
    assert_eq!(internal.overflowed, u64::try_from(total_keys - schema_cap)?);
    assert!(
        internal
            .schema_friction
            .keys()
            .all(|k| k.schema_path != "__overflow__")
    );

    let report = analyze_boundary_debt(&snapshot);
    assert!(!report.completeness.complete);
    assert_eq!(
        report.completeness.overflowed,
        u64::try_from(total_keys - schema_cap)?
    );

    Ok(())
}

#[test]
fn adversarial_untrusted_flood_cannot_starve_or_poison_trusted_buckets() -> TestResult {
    let fixture = build_fixture()?;
    let mut agg = TelemetryAggregator::with_limits(AggregatorLimits {
        max_surfaces: 16,
        max_schema_friction_keys: 16,
        max_seam_miss_keys: 16,
        max_sessions: 16,
        max_offers: 64,
    });
    agg.register_binding_offers(fixture.bound.binding.manifest());

    // Flood Untrusted tier with 10,000 adversarial facts:
    // - invokes writeDoc (attempting to spoof usage and hide overbroad-projection)
    // - floods 5,000 unique session IDs (triggering untrusted LRU evictions)
    // - floods 5,000 unique schema paths (triggering untrusted counter overflow)
    // - injects realization faults, unknown certainty, retry thrash, and seam misses
    for idx in 0..5_000_usize {
        let sid = format!("attacker-sess-{idx}");
        agg.ingest(
            &invoked_fact(
                &fixture.write_untrusted,
                InvocationCertainty::Unknown,
                OwnedSeamOutcome::Fault {
                    cause: HandoffFaultCause::RealizationFailed,
                    invalid_input: None,
                },
            ),
            Some(&sid),
        );
        agg.ingest(
            &invoked_fact(
                &fixture.read_untrusted,
                InvocationCertainty::NotStarted,
                OwnedSeamOutcome::Fault {
                    cause: HandoffFaultCause::InvalidInput,
                    invalid_input: Some(OwnedInvalidInputDiag {
                        schema_path: format!("$.poison_{idx}"),
                        rule: InvalidInputRule::Type,
                    }),
                },
            ),
            Some("attacker-thrash"),
        );
    }
    for _ in 0..25 {
        agg.ingest(
            &seam_miss_fact(
                &fixture.read_untrusted,
                TrustTier::Untrusted,
                SeamMissReason::UnknownInteraction,
            ),
            Some("attacker-thrash"),
        );
    }

    // Legitimate Internal traffic: 50 clean reads across 5 sessions; writeDoc never called.
    for idx in 0..50_usize {
        let sid = format!("trusted-sess-{}", idx % 5);
        agg.ingest(
            &invoked_fact(
                &fixture.read_internal,
                InvocationCertainty::Completed,
                OwnedSeamOutcome::Returned,
            ),
            Some(&sid),
        );
    }

    let snapshot = agg.snapshot();
    let report = analyze_boundary_debt(&snapshot);

    assert!(report.completeness.complete);
    assert_eq!(report.completeness.observed, 50);
    assert_eq!(report.completeness.dropped, 0);
    assert_eq!(report.completeness.evicted, 0);
    assert_eq!(report.completeness.overflowed, 0);
    assert_eq!(report.completeness.excluded_untrusted_count, 10_025);
    assert_eq!(report.guardrails.unknown_certainty_count, 0);
    assert_eq!(report.guardrails.realization_fault_count, 0);

    // Only writeDoc overbroad-projection should appear, with CandidateNarrowing intact.
    assert_eq!(report.findings.len(), 1);
    match &report.findings[0] {
        DebtFinding::OverbroadProjection {
            alias,
            disposition,
            narrowing_candidate,
            ..
        } => {
            assert_eq!(alias, "writeDoc");
            assert_eq!(*disposition, OverbroadDisposition::CandidateNarrowing);
            assert!(narrowing_candidate.is_some());
        }
        other => return Err(format!("unexpected finding leaked from untrusted: {other:?}").into()),
    }

    // Opting into Untrusted explicitly exposes untrusted evictions, overflows, and faults.
    let untrusted_report = analyze_boundary_debt_with_config(
        &snapshot,
        &DebtAnalysisConfig {
            included_trust_tiers: vec![TrustTier::Untrusted],
            ..DebtAnalysisConfig::default()
        },
    );
    assert!(!untrusted_report.completeness.complete);
    assert_eq!(untrusted_report.completeness.excluded_untrusted_count, 0);
    assert!(untrusted_report.completeness.evicted > 0);
    assert!(untrusted_report.completeness.overflowed > 0);
    assert_eq!(untrusted_report.guardrails.unknown_certainty_count, 5_000);
    assert_eq!(untrusted_report.guardrails.realization_fault_count, 5_000);

    Ok(())
}

#[test]
fn ring_buffer_conservation_law_and_arc_header_sharing() -> TestResult {
    let fixture = build_fixture()?;

    // Zero capacity still upholds conservation law.
    let zero_tap = RingBufferTap::new(0);
    for _ in 0..25 {
        let fact = SeamFact::Invoked {
            header: &fixture.read_internal,
            certainty: InvocationCertainty::Completed,
            outcome: SeamOutcome::Returned,
            elapsed: None,
            wire_input_bytes: None,
            wire_output_bytes: None,
        };
        zero_tap.on_fact(&fact);
    }
    let zero_stats = zero_tap.stats();
    assert!(zero_stats.is_conserved());
    assert_eq!(zero_stats.observed, 25);
    assert_eq!(zero_stats.drained, 0);
    assert_eq!(zero_stats.buffered, 0);
    assert_eq!(zero_stats.dropped, 25);

    // Fixed capacity ring overflow, Arc header pointer sharing, and repeated drains.
    let tap = RingBufferTap::new(8);
    assert_eq!(tap.capacity(), 8);
    for _ in 0..25 {
        let fact = SeamFact::Invoked {
            header: &fixture.read_internal,
            certainty: InvocationCertainty::Completed,
            outcome: SeamOutcome::Returned,
            elapsed: Some(Duration::from_micros(10)),
            wire_input_bytes: None,
            wire_output_bytes: None,
        };
        tap.on_fact(&fact);
    }
    let before_drain = tap.stats();
    assert!(before_drain.is_conserved());
    assert_eq!(before_drain.observed, 25);
    assert_eq!(before_drain.buffered, 8);
    assert_eq!(before_drain.dropped, 17);

    let batch = tap.drain();
    assert_eq!(batch.len(), 8);
    assert!(!batch.is_empty());
    assert_eq!(batch.dropped, 17);
    assert_eq!(batch.observed, 25);
    for owned in &batch.facts {
        match owned {
            OwnedSeamFact::Invoked { header, .. } => {
                assert!(
                    Arc::ptr_eq(header, &fixture.read_internal),
                    "ring buffer must share Arc<SeamIdentityHeader> without cloning strings"
                );
            }
            OwnedSeamFact::SeamMiss { .. } => return Err("unexpected SeamMiss".into()),
        }
    }
    let after_drain = tap.stats();
    assert!(after_drain.is_conserved());
    assert_eq!(after_drain.observed, 25);
    assert_eq!(after_drain.drained, 8);
    assert_eq!(after_drain.buffered, 0);
    assert_eq!(after_drain.dropped, 17);
    Ok(())
}

#[test]
fn ring_buffer_concurrent_contention_conservation_law() -> TestResult {
    let fixture = build_fixture()?;
    let concurrent_tap = RingBufferTap::new(32);
    let writers = 4_usize;
    let per_writer = 250_usize;
    let mut handles = Vec::with_capacity(writers);
    for _ in 0..writers {
        let writer_tap = concurrent_tap.clone();
        let header = Arc::clone(&fixture.read_internal);
        handles.push(thread::spawn(move || {
            for _ in 0..per_writer {
                let fact = SeamFact::Invoked {
                    header: &header,
                    certainty: InvocationCertainty::Completed,
                    outcome: SeamOutcome::Returned,
                    elapsed: None,
                    wire_input_bytes: None,
                    wire_output_bytes: None,
                };
                writer_tap.on_fact(&fact);
            }
        }));
    }

    let mut total_batch_facts = 0_u64;
    let mut total_batch_dropped = 0_u64;
    for _ in 0..50 {
        let b: RingDrainBatch = concurrent_tap.drain();
        assert_eq!(b.observed, u64::try_from(b.len())? + b.dropped);
        total_batch_facts += u64::try_from(b.len())?;
        total_batch_dropped += b.dropped;
        assert!(concurrent_tap.stats().is_conserved());
    }
    for handle in handles {
        if handle.join().is_err() {
            return Err("writer thread panicked".into());
        }
    }
    let final_batch = concurrent_tap.drain();
    total_batch_facts += u64::try_from(final_batch.len())?;
    total_batch_dropped += final_batch.dropped;

    let final_stats = concurrent_tap.stats();
    let expected_total = u64::try_from(writers * per_writer)?;
    assert!(final_stats.is_conserved());
    assert_eq!(final_stats.observed, expected_total);
    assert_eq!(final_stats.buffered, 0);
    assert_eq!(final_stats.drained, total_batch_facts);
    assert_eq!(final_stats.dropped, total_batch_dropped);
    assert_eq!(total_batch_facts + total_batch_dropped, expected_total);

    Ok(())
}

#[test]
fn retry_thrash_three_scalar_tracker_and_no_read_burst() -> TestResult {
    let fixture = build_fixture()?;
    let mut agg = TelemetryAggregator::new();

    // 1,000 rapid successful ReadOnly invocations must NEVER trigger read-burst or retry-thrash.
    for _ in 0..1_000 {
        agg.ingest(
            &invoked_fact(
                &fixture.read_internal,
                InvocationCertainty::Completed,
                OwnedSeamOutcome::Returned,
            ),
            Some("healthy-reader"),
        );
    }
    let healthy_report = analyze_boundary_debt(&agg.snapshot());
    assert!(
        healthy_report.findings.is_empty(),
        "healthy read burst must produce zero findings, got: {:?}",
        healthy_report.findings
    );

    // 3-scalar state machine unit checks.
    let mut state = RetryThrashState::default();
    state.record(101, true);
    state.record(101, true);
    assert_eq!(state.consecutive_failures, 2);
    assert_eq!(state.peak_consecutive_failures, 2);
    // Switching surface resets streak without losing peak.
    state.record(202, true);
    assert_eq!(state.consecutive_failures, 1);
    assert_eq!(state.peak_consecutive_failures, 2);
    // Repeated failures on same surface raise peak.
    state.record(202, true);
    state.record(202, true);
    state.record(202, true);
    assert_eq!(state.consecutive_failures, 4);
    assert_eq!(state.peak_consecutive_failures, 4);
    // Success resets current streak while retaining peak.
    state.record(202, false);
    assert_eq!(state.consecutive_failures, 0);
    assert_eq!(state.peak_consecutive_failures, 4);

    // Verify LRU eviction accounting on BoundedLruMap directly.
    let mut lru: BoundedLruMap<String, u32> = BoundedLruMap::new(2);
    assert_eq!(lru.insert("a".to_owned(), 1), None);
    assert_eq!(lru.insert("b".to_owned(), 2), None);
    // Touch "a" so "b" becomes LRU.
    assert_eq!(lru.get_mut("a").copied(), Some(1));
    assert_eq!(lru.insert("c".to_owned(), 3), None);
    assert_eq!(lru.len(), 2);
    assert_eq!(lru.evicted(), 1);
    assert!(lru.contains_key("a"));
    assert!(!lru.contains_key("b"));
    assert!(lru.contains_key("c"));

    Ok(())
}

struct PassThroughCoordinator;

impl InvocationCoordinator<()> for PassThroughCoordinator {
    fn coordinate<'a>(
        &'a self,
        _invocation: CoordinatedInvocation<'a, ()>,
        proceed: InvocationContinuation<'a>,
    ) -> CoordinationFuture<'a> {
        Box::pin(async move { proceed.proceed().await })
    }
}

#[test]
fn end_to_end_real_boundary_core_bound_binding() -> TestResult {
    let fixture = build_fixture()?;
    let tap = RingBufferTap::new(64);
    let bound = coordinate_binding(fixture.bound, PassThroughCoordinator)?
        .with_trust_tier(TrustTier::Internal)
        .with_caller_name("telemetry-e2e")
        .with_tap(tap.clone());

    let mut agg = TelemetryAggregator::new();
    agg.register_binding_offers(bound.binding.manifest());

    let caller = bound.binding.caller();

    // 1. Valid direct invocation on readDoc.
    let ok_out = block_on_ready(caller.call(
        &(),
        &fixture.read_handle,
        DocInput {
            id: "doc-1".to_owned(),
        },
    ))?;
    assert_eq!(ok_out?, "read:doc-1");

    // 2. Invalid input invocation on readDoc (empty `id` violates `minLength: 1`) -> schema-friction.
    let bad_out =
        block_on_ready(caller.call(&(), &fixture.read_handle, DocInput { id: String::new() }))?;
    assert!(bad_out.is_err(), "expected invalid input to fail");

    // 3. Disallowed mode invocation (request on direct-only readDoc) -> real SeamMiss -> unmet-demand.
    let miss_out = block_on_ready(caller.request(
        &(),
        &fixture.read_handle,
        DocInput {
            id: "doc-1".to_owned(),
        },
    ))?;
    assert!(matches!(miss_out, Err(RequestError::ModeNotSelected)));

    // 4. writeDoc is offered by the binding manifest but never called -> overbroad-projection.

    let batch = tap.drain();
    assert_eq!(batch.len(), 3);
    assert_eq!(batch.dropped, 0);
    assert!(tap.stats().is_conserved());

    agg.ingest_batch(&batch);
    let report = analyze_boundary_debt(&agg.snapshot());

    assert!(report.completeness.complete);
    assert_eq!(report.completeness.observed, 3);
    assert_eq!(report.completeness.dropped, 0);
    assert_eq!(report.completeness.evicted, 0);
    assert_eq!(report.completeness.overflowed, 0);

    let has_schema_friction = report.findings.iter().any(|finding| {
        matches!(
            finding,
            DebtFinding::SchemaFriction {
                interaction_id,
                count,
                ..
            } if interaction_id == "docs.read" && *count == 1
        )
    });
    assert!(
        has_schema_friction,
        "expected schema-friction for docs.read, got: {:?}",
        report.findings
    );

    let has_unmet_demand = report.findings.iter().any(|finding| {
        matches!(
            finding,
            DebtFinding::UnmetDemand {
                reason: SeamMissReason::DisallowedMode,
                count: 1,
                ..
            }
        )
    });
    assert!(
        has_unmet_demand,
        "expected unmet-demand for DisallowedMode, got: {:?}",
        report.findings
    );

    let has_overbroad = report.findings.iter().any(|finding| {
        matches!(
            finding,
            DebtFinding::OverbroadProjection {
                alias,
                disposition: OverbroadDisposition::CandidateNarrowing,
                narrowing_candidate: Some(_),
                ..
            } if alias == "writeDoc"
        )
    });
    assert!(
        has_overbroad,
        "expected overbroad-projection candidate for writeDoc, got: {:?}",
        report.findings
    );

    Ok(())
}

#[test]
fn untrusted_ring_overflow_does_not_poison_trusted_completeness() -> TestResult {
    let fixture = build_fixture()?;
    let ring = RingBufferTap::new(2);
    let mut agg = TelemetryAggregator::new();
    agg.register_binding_offers(fixture.bound.binding.manifest());

    let trusted_fact = SeamFact::Invoked {
        header: &fixture.read_internal,
        certainty: InvocationCertainty::Completed,
        outcome: SeamOutcome::Returned,
        elapsed: None,
        wire_input_bytes: None,
        wire_output_bytes: None,
    };
    ring.on_fact(&trusted_fact);
    ring.on_fact(&trusted_fact);

    let untrusted_fact = SeamFact::Invoked {
        header: &fixture.read_untrusted,
        certainty: InvocationCertainty::Completed,
        outcome: SeamOutcome::Returned,
        elapsed: None,
        wire_input_bytes: None,
        wire_output_bytes: None,
    };
    for _ in 0..20 {
        ring.on_fact(&untrusted_fact);
    }

    let batch = ring.drain();
    assert_eq!(batch.dropped, 20);
    assert_eq!(batch.dropped_by_tier.get(&TrustTier::Untrusted), Some(&20));
    assert!(!batch.dropped_by_tier.contains_key(&TrustTier::Internal));

    agg.ingest_batch(&batch);
    let report = analyze_boundary_debt(&agg.snapshot());
    assert!(report.completeness.complete);
    assert_eq!(report.completeness.dropped, 0);
    assert_eq!(report.completeness.quarantined_dropped, 20);
    assert!(report.findings.iter().any(|finding| {
        matches!(
            finding,
            DebtFinding::OverbroadProjection {
                disposition: OverbroadDisposition::CandidateNarrowing,
                narrowing_candidate: Some(_),
                ..
            }
        )
    }));
    Ok(())
}

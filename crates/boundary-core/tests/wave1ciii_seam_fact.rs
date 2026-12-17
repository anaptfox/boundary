// Synchronous fixture handlers retain the async authoring form used by hosts.
// unknown_lints keeps this Clippy allowance compatible with the Rust 1.88 floor.
#![allow(unknown_lints, clippy::unused_async_trait_impl)]

//! Conformance and behavioral tests for Wave 1C-iii zero-payload `SeamFact`,
//! `SeamTap`, `AuditSink`, and `MonotonicClock`.

use std::{
    error::Error,
    fmt,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use boundary_core::{
    ChangeFootprint, ChangesState, DeclaredErrorCodec, Handler, Interaction, NoError,
    PortableFault, PortableSchema, ReadFootprint, ReadOnly, StaticInteractionId, WireCodec,
    WireError,
    handoff::{HandoffFaultCause, HandoffInvocation, checked_handoff},
    interaction_id,
    lifecycle::{
        Admission, AdmissionDecision, AdmissionRequest, AuditError, AuditFuture, AuditSink,
        AuditWhen, BindResult, Bound, CallerError, CoordinatedInvocation, CoordinationFuture,
        DeclaredEffectClass, InstallationId, InteractionMode, InvalidInputDiag, InvalidInputRule,
        InvocationCertainty, InvocationContinuation, InvocationCoordinator, MonotonicClock,
        OwnedSeamFact, OwnedSeamOutcome, ProjectionModes, RealizationId, RequestCapability,
        RequestCapabilityFault, RequestControlDigest, RequestError, RequestIdentity, SeamFact,
        SeamIdentityHeader, SeamMissReason, SeamOutcome, SeamTap, SystemMonotonicClock, TrustTier,
        audit_binding, bind, compile_interaction, coordinate_binding, direct_realization,
        identified_request_realization, install, project, restrict_binding, select, tap_binding,
    },
};
use futures::executor::block_on;
use serde_json::{Value, json};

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
struct ReadDoc {
    id: String,
}

struct ReadDocCodec;

impl WireCodec<ReadDoc> for ReadDocCodec {
    fn schema() -> Result<PortableSchema, WireError> {
        PortableSchema::from_value(json!({
            "type": "object",
            "properties": { "id": { "type": "string", "minLength": 1 } },
            "required": ["id"],
            "additionalProperties": false
        }))
        .map_err(|error| WireError::Schema(error.to_string()))
    }

    fn encode(value: &ReadDoc) -> Result<Value, WireError> {
        Ok(json!({ "id": value.id }))
    }

    fn decode(value: Value) -> Result<ReadDoc, WireError> {
        let Value::Object(mut map) = value else {
            return Err(WireError::Decode("expected object".to_owned()));
        };
        let Some(Value::String(id)) = map.remove("id") else {
            return Err(WireError::Decode("missing id".to_owned()));
        };
        if id.is_empty() || !map.is_empty() {
            return Err(WireError::Decode("invalid id".to_owned()));
        }
        Ok(ReadDoc { id })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct DocNotFound {
    id: String,
}

impl fmt::Display for DocNotFound {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "document not found: {}", self.id)
    }
}

impl Error for DocNotFound {}

impl PortableFault for DocNotFound {
    fn code(&self) -> &'static str {
        "doc-not-found"
    }
}

struct DocNotFoundCodec;

impl DeclaredErrorCodec<DocNotFound> for DocNotFoundCodec {
    fn schema() -> Result<Option<PortableSchema>, WireError> {
        PortableSchema::from_value(json!({
            "type": "object",
            "properties": { "id": { "type": "string" } },
            "required": ["id"],
            "additionalProperties": false
        }))
        .map(Some)
        .map_err(|error| WireError::Schema(error.to_string()))
    }

    fn encode(error: &DocNotFound) -> Result<Value, WireError> {
        Ok(json!({ "id": error.id }))
    }

    fn decode(value: Value) -> Result<DocNotFound, WireError> {
        let Value::Object(mut map) = value else {
            return Err(WireError::Decode("expected object".to_owned()));
        };
        let Some(Value::String(id)) = map.remove("id") else {
            return Err(WireError::Decode("missing id".to_owned()));
        };
        Ok(DocNotFound { id })
    }
}

impl Interaction for ReadDoc {
    const ID: StaticInteractionId = interaction_id!("docs.read");
    type Output = String;
    type Error = DocNotFound;
    type Effect = ReadOnly;
    type InputCodec = ReadDocCodec;
    type OutputCodec = TextCodec;
    type ErrorCodec = DocNotFoundCodec;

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
        ReadDocCodec::schema()
    }

    fn encode(value: &WriteDoc) -> Result<Value, WireError> {
        Ok(json!({ "id": value.id }))
    }

    fn decode(value: Value) -> Result<WriteDoc, WireError> {
        ReadDocCodec::decode(value).map(|doc| WriteDoc { id: doc.id })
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

struct HostContext {
    actor: String,
    allow: AtomicBool,
    allow_child: AtomicBool,
    calls: AtomicUsize,
}

impl HostContext {
    fn new(actor: &str) -> Self {
        Self {
            actor: actor.to_owned(),
            allow: AtomicBool::new(true),
            allow_child: AtomicBool::new(true),
            calls: AtomicUsize::new(0),
        }
    }
}

struct ToggleAdmission {
    child: bool,
}

impl Admission<HostContext> for ToggleAdmission {
    async fn admit<'a>(&'a self, request: AdmissionRequest<'a, HostContext>) -> AdmissionDecision {
        let allowed = if self.child {
            request.context().allow_child.load(Ordering::Acquire)
        } else {
            request.context().allow.load(Ordering::Acquire)
        };
        if allowed {
            AdmissionDecision::Admit
        } else {
            AdmissionDecision::Deny {
                code: if self.child {
                    "child-denied".to_owned()
                } else {
                    "parent-denied".to_owned()
                },
            }
        }
    }
}

struct ReadHandler;

impl Handler<ReadDoc, HostContext> for ReadHandler {
    async fn handle(&self, ctx: &HostContext, input: ReadDoc) -> Result<String, DocNotFound> {
        ctx.calls.fetch_add(1, Ordering::SeqCst);
        if input.id == "missing" {
            return Err(DocNotFound { id: input.id });
        }
        Ok(format!("read:{}:{}", ctx.actor, input.id))
    }
}

struct WriteHandler;

impl Handler<WriteDoc, HostContext> for WriteHandler {
    async fn handle(&self, ctx: &HostContext, input: WriteDoc) -> Result<String, NoError> {
        ctx.calls.fetch_add(1, Ordering::SeqCst);
        Ok(format!("wrote:{}", input.id))
    }
}

struct WriteRequest;

impl RequestCapability<WriteDoc, HostContext> for WriteRequest {
    async fn request<'a>(
        &'a self,
        ctx: &'a HostContext,
        input: WriteDoc,
    ) -> Result<Value, RequestCapabilityFault> {
        ctx.calls.fetch_add(1, Ordering::SeqCst);
        Ok(json!(format!("proposal:{}", input.id)))
    }
}

struct PassThroughCoordinator;

impl InvocationCoordinator<HostContext> for PassThroughCoordinator {
    fn coordinate<'a>(
        &'a self,
        _invocation: CoordinatedInvocation<'a, HostContext>,
        proceed: InvocationContinuation<'a>,
    ) -> CoordinationFuture<'a> {
        Box::pin(async move { proceed.proceed().await })
    }
}

struct MockClock {
    ticks: Vec<Option<u128>>,
    index: AtomicUsize,
}

impl MockClock {
    fn new(ticks: Vec<Option<u128>>) -> Self {
        Self {
            ticks,
            index: AtomicUsize::new(0),
        }
    }
}

impl MonotonicClock for MockClock {
    fn now_nanos(&self) -> Option<u128> {
        let idx = self.index.fetch_add(1, Ordering::SeqCst);
        self.ticks.get(idx).copied().flatten()
    }
}

#[derive(Default)]
struct RecordingTap {
    facts: Arc<Mutex<Vec<OwnedSeamFact>>>,
}

impl RecordingTap {
    fn facts(&self) -> Arc<Mutex<Vec<OwnedSeamFact>>> {
        Arc::clone(&self.facts)
    }
}

impl SeamTap for RecordingTap {
    fn on_fact(&self, fact: &SeamFact<'_>) {
        if let Ok(mut guard) = self.facts.lock() {
            guard.push(fact.to_owned());
        }
    }
}

struct RecordingAudit {
    when: Option<AuditWhen>,
    entries: Arc<Mutex<Vec<(String, OwnedSeamFact)>>>,
    errors: Arc<Mutex<Vec<(AuditError, OwnedSeamFact)>>>,
    fail_message: Option<String>,
}

impl RecordingAudit {
    fn default_all() -> Self {
        Self {
            when: None,
            entries: Arc::default(),
            errors: Arc::default(),
            fail_message: None,
        }
    }

    fn consequential() -> Self {
        Self {
            when: Some(AuditWhen::Consequential),
            entries: Arc::default(),
            errors: Arc::default(),
            fail_message: None,
        }
    }

    fn failing(message: &str) -> Self {
        Self {
            when: Some(AuditWhen::All),
            entries: Arc::default(),
            errors: Arc::default(),
            fail_message: Some(message.to_owned()),
        }
    }
}

impl AuditSink<HostContext> for RecordingAudit {
    fn when(&self) -> AuditWhen {
        self.when.unwrap_or_default()
    }

    fn record<'a>(&'a self, fact: SeamFact<'a>, context: &'a HostContext) -> AuditFuture<'a> {
        let actor = context.actor.clone();
        let owned = fact.to_owned();
        let entries = Arc::clone(&self.entries);
        let fail_message = self.fail_message.clone();
        Box::pin(async move {
            if let Ok(mut guard) = entries.lock() {
                guard.push((actor, owned));
            }
            if let Some(msg) = fail_message {
                return Err(AuditError::new(msg));
            }
            Ok(())
        })
    }

    fn on_error(&self, error: &AuditError, fact: &SeamFact<'_>) {
        if let Ok(mut guard) = self.errors.lock() {
            guard.push((error.clone(), fact.to_owned()));
        }
    }
}

fn expect_bound<C: Sync + ?Sized, A>(
    result: BindResult<C, A>,
) -> Result<Bound<C, A>, Box<dyn Error>> {
    match result {
        BindResult::Bound(bound) => Ok(*bound),
        BindResult::Unrealized(report) => Err(format!("unrealized: {:?}", report.issues()).into()),
    }
}

struct Fixture {
    bound: Bound<HostContext, ToggleAdmission>,
    read_handle: boundary_core::lifecycle::ProjectionHandle<ReadDoc>,
    write_handle: boundary_core::lifecycle::ProjectionHandle<WriteDoc>,
    request_only_write: boundary_core::lifecycle::ProjectionHandle<WriteDoc>,
    other_read_handle: boundary_core::lifecycle::ProjectionHandle<ReadDoc>,
}

fn build_fixture() -> Result<Fixture, Box<dyn Error>> {
    let read = compile_interaction::<ReadDoc>()?;
    let write = compile_interaction::<WriteDoc>()?;
    let projection = project([
        select("readDoc", &read, ProjectionModes::Direct)?,
        select("writeDoc", &write, ProjectionModes::DirectAndRequest)?,
    ])?;
    let request_only_proj = project([select("writeDoc", &write, ProjectionModes::Request)?])?;
    let other_proj = project([select("otherRead", &read, ProjectionModes::Direct)?])?;
    let installed = install(
        InstallationId::new("seam:fixture:1")?,
        [
            direct_realization(&read, RealizationId::new("seam:read:1")?, ReadHandler),
            direct_realization(&write, RealizationId::new("seam:write:1")?, WriteHandler),
            identified_request_realization(
                &write,
                RealizationId::new("seam:write:req:1")?,
                RequestIdentity::new(
                    RequestControlDigest::parse(format!("sha256:{}", "a".repeat(64)))?,
                    PortableSchema::from_value(json!({ "type": "string" }))?,
                ),
                WriteRequest,
            ),
        ],
    )?;
    let bound = expect_bound(bind(
        &projection,
        &installed.installation,
        ToggleAdmission { child: false },
    ))?;
    let read_handle = projection.handles().get("readDoc", &read)?;
    let write_handle = projection.handles().get("writeDoc", &write)?;
    let request_only_write = request_only_proj.handles().get("writeDoc", &write)?;
    let other_read_handle = other_proj.handles().get("otherRead", &read)?;
    Ok(Fixture {
        bound,
        read_handle,
        write_handle,
        request_only_write,
        other_read_handle,
    })
}

type ConformanceHeaders = (
    Fixture,
    Arc<SeamIdentityHeader>,
    Arc<SeamIdentityHeader>,
    Arc<SeamIdentityHeader>,
);

fn build_conformance_headers() -> Result<ConformanceHeaders, Box<dyn Error>> {
    let fixture = build_fixture()?;
    let manifest = fixture.bound.binding.manifest();
    let read_bound = manifest
        .interactions()
        .iter()
        .find(|entry| entry.alias() == "readDoc" && entry.mode() == InteractionMode::Direct)
        .ok_or("missing readDoc")?;
    let write_direct = manifest
        .interactions()
        .iter()
        .find(|entry| entry.alias() == "writeDoc" && entry.mode() == InteractionMode::Direct)
        .ok_or("missing writeDoc direct")?;
    let write_request = manifest
        .interactions()
        .iter()
        .find(|entry| entry.alias() == "writeDoc" && entry.mode() == InteractionMode::Request)
        .ok_or("missing writeDoc request")?;

    let read_header = Arc::new(SeamIdentityHeader::from_bound(
        manifest,
        read_bound,
        TrustTier::Authenticated,
        Some("web-app".to_owned()),
    )?);
    let mutation_header = Arc::new(SeamIdentityHeader::from_bound(
        manifest,
        write_direct,
        TrustTier::Internal,
        Some("worker".to_owned()),
    )?);
    let request_header = Arc::new(SeamIdentityHeader::from_bound(
        manifest,
        write_request,
        TrustTier::Untrusted,
        Some("agent".to_owned()),
    )?);
    Ok((fixture, read_header, mutation_header, request_header))
}

#[test]
fn conformance_declared_effect_class_and_consequential_predicates() -> Result<(), Box<dyn Error>> {
    let vector: Value =
        serde_json::from_str(include_str!("../../../tests/conformance/v1/seam-fact.json"))?;

    for case in vector["declaredEffectClassCases"]
        .as_array()
        .ok_or("missing declaredEffectClassCases")?
    {
        let mode: InteractionMode = serde_json::from_value(case["mode"].clone())?;
        let changes: Vec<String> = serde_json::from_value(case["changes"].clone())?;
        let actual = DeclaredEffectClass::from_mode_and_changes(mode, &changes);
        let expected: DeclaredEffectClass = serde_json::from_value(case["expected"].clone())?;
        assert_eq!(actual, expected);
        assert_eq!(serde_json::to_value(actual)?, case["expected"]);
    }

    let (_fixture, read_header, mutation_header, request_header) = build_conformance_headers()?;
    for case in vector["consequentialPredicateCases"]
        .as_array()
        .ok_or("missing consequentialPredicateCases")?
    {
        let class: DeclaredEffectClass =
            serde_json::from_value(case["declaredEffectClass"].clone())?;
        let header = match class {
            DeclaredEffectClass::ReadOnly => &read_header,
            DeclaredEffectClass::DirectMutation => &mutation_header,
            DeclaredEffectClass::ControlledRequest => &request_header,
        };
        let (certainty, outcome) = match case["outcomeKind"].as_str().ok_or("missing kind")? {
            "returned" => (InvocationCertainty::Completed, SeamOutcome::Returned),
            "proposed" => (InvocationCertainty::NotStarted, SeamOutcome::Proposed),
            "declared-error" => (
                InvocationCertainty::Completed,
                SeamOutcome::DeclaredError {
                    code: "doc-not-found",
                },
            ),
            "denied" => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Denied {
                    code: "policy",
                    stage: 0,
                },
            ),
            "fault" => (
                InvocationCertainty::Unknown,
                SeamOutcome::Fault {
                    cause: HandoffFaultCause::RealizationFailed,
                    invalid_input: None,
                },
            ),
            other => return Err(format!("unexpected outcomeKind: {other}").into()),
        };
        let fact = SeamFact::Invoked {
            header,
            certainty,
            outcome,
            elapsed: Some(Duration::from_millis(5)),
            wire_input_bytes: Some(128),
            wire_output_bytes: Some(64),
        };
        assert_eq!(
            fact.is_consequential(),
            case["consequential"]
                .as_bool()
                .ok_or("missing consequential")?
        );
        let owned = fact.to_owned();
        assert_eq!(owned.as_borrowed(), fact);
        if let OwnedSeamFact::Invoked {
            header: owned_hdr, ..
        } = &owned
        {
            assert!(Arc::ptr_eq(header, owned_hdr));
        }
    }
    Ok(())
}

#[test]
fn conformance_observation_conversion_strips_fields_and_rejects_seam_miss()
-> Result<(), Box<dyn Error>> {
    let vector: Value =
        serde_json::from_str(include_str!("../../../tests/conformance/v1/seam-fact.json"))?;
    let (fixture, read_header, _mutation_header, request_header) = build_conformance_headers()?;
    let manifest = fixture.bound.binding.manifest();

    let conv = &vector["observationConversion"];
    assert_eq!(conv["rejectSeamMiss"], json!(true));
    let miss = SeamFact::SeamMiss {
        binding_digest: manifest.binding_digest(),
        projection_digest: manifest.projection_digest(),
        installation_id: manifest.installation_id(),
        trust_tier: TrustTier::Untrusted,
        caller_name: Some("public-mcp"),
        reason: SeamMissReason::Revoked,
        elapsed: Some(Duration::from_micros(40)),
    };
    assert!(miss.is_consequential());
    assert!(miss.to_observation(None).is_err());

    let stripped_fields = conv["strippedFields"]
        .as_array()
        .ok_or("missing strippedFields")?;
    for case in conv["invokedOutcomes"]
        .as_array()
        .ok_or("missing invokedOutcomes")?
    {
        let mode: InteractionMode = serde_json::from_value(case["mode"].clone())?;
        let certainty: InvocationCertainty = serde_json::from_value(case["certainty"].clone())?;
        let valid = case["valid"].as_bool().ok_or("missing valid")?;
        let header = match mode {
            InteractionMode::Direct => &read_header,
            InteractionMode::Request => &request_header,
        };
        let outcome = match case["outcomeKind"].as_str().ok_or("missing kind")? {
            "returned" => SeamOutcome::Returned,
            "proposed" => SeamOutcome::Proposed,
            "declared-error" => SeamOutcome::DeclaredError {
                code: "doc-not-found",
            },
            "denied" => SeamOutcome::Denied {
                code: "policy",
                stage: 2,
            },
            "fault" => SeamOutcome::Fault {
                cause: HandoffFaultCause::InvalidInput,
                invalid_input: Some(InvalidInputDiag {
                    schema_path: "$.<additional>",
                    rule: InvalidInputRule::AdditionalProperties,
                }),
            },
            other => return Err(format!("unexpected outcomeKind: {other}").into()),
        };
        let fact = SeamFact::Invoked {
            header,
            certainty,
            outcome,
            elapsed: Some(Duration::from_nanos(987_654)),
            wire_input_bytes: Some(512),
            wire_output_bytes: Some(256),
        };
        let converted = fact.to_observation(Some(json!({ "req": "r-1" })));
        assert_eq!(converted.is_ok(), valid, "case: {case}");
        if let Ok(obs) = converted {
            let obj = obs
                .as_value()
                .as_object()
                .ok_or("observation must be object")?;
            for field in stripped_fields {
                let key = field.as_str().ok_or("stripped field must be string")?;
                assert!(
                    !obj.contains_key(key),
                    "non-portable field `{key}` leaked into InvocationObservation"
                );
            }
            assert_eq!(obj.get("correlation"), Some(&json!({ "req": "r-1" })));
        }
    }

    Ok(())
}

#[test]
fn zero_context_tap_and_mock_clock_determinism() -> Result<(), Box<dyn Error>> {
    let fixture = build_fixture()?;
    let tap = RecordingTap::default();
    let seen = tap.facts();
    let clock = MockClock::new(vec![
        Some(1_000_000),
        Some(3_500_000),
        Some(10_000_000),
        Some(10_250_000),
    ]);
    let bound = tap_binding(
        fixture
            .bound
            .with_trust_tier(TrustTier::Authenticated)
            .with_caller_name("billing-service")
            .with_clock(clock),
        tap,
    );
    assert_eq!(bound.binding.trust_tier(), TrustTier::Authenticated);
    assert_eq!(bound.binding.caller_name(), Some("billing-service"));

    let ctx = HostContext::new("alice");
    let first = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.read_handle,
        ReadDoc {
            id: "doc-1".to_owned(),
        },
    ))?;
    assert_eq!(first, "read:alice:doc-1");

    let second = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.read_handle,
        ReadDoc {
            id: "doc-2".to_owned(),
        },
    ))?;
    assert_eq!(second, "read:alice:doc-2");

    let facts = seen.lock().map_err(|_| "lock poisoned")?;
    assert_eq!(facts.len(), 2);
    let (
        OwnedSeamFact::Invoked {
            header: h1,
            certainty: c1,
            outcome: o1,
            elapsed: e1,
            ..
        },
        OwnedSeamFact::Invoked {
            header: h2,
            elapsed: e2,
            ..
        },
    ) = (&facts[0], &facts[1])
    else {
        return Err("expected Invoked facts".into());
    };
    assert!(Arc::ptr_eq(h1, h2), "headers must be Arc-shared in O(1)");
    assert_eq!(*c1, InvocationCertainty::Completed);
    assert_eq!(*o1, OwnedSeamOutcome::Returned);
    assert_eq!(*e1, Some(Duration::from_micros(2500)));
    assert_eq!(*e2, Some(Duration::from_micros(250)));
    assert_eq!(h1.trust_tier(), TrustTier::Authenticated);
    assert_eq!(h1.caller_name(), Some("billing-service"));
    assert_eq!(h1.declared_effect_class(), DeclaredEffectClass::ReadOnly);
    Ok(())
}

#[test]
fn audit_when_all_vs_consequential_and_on_error_isolation() -> Result<(), Box<dyn Error>> {
    assert_eq!(AuditWhen::default(), AuditWhen::All);
    let fixture = build_fixture()?;
    let all_sink = RecordingAudit::default_all();
    let all_entries = Arc::clone(&all_sink.entries);

    let consequential_sink = RecordingAudit::consequential();
    let consequential_entries = Arc::clone(&consequential_sink.entries);

    let failing_sink = RecordingAudit::failing("audit store unavailable");
    let failing_errors = Arc::clone(&failing_sink.errors);

    let bound = audit_binding(
        audit_binding(audit_binding(fixture.bound, all_sink), consequential_sink),
        failing_sink,
    );
    let ctx = HostContext::new("auditor-alice");

    // 1. Successful read-only call: audited by All + failing_sink, skipped by Consequential.
    let read_out = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.read_handle,
        ReadDoc {
            id: "doc-1".to_owned(),
        },
    ))?;
    assert_eq!(read_out, "read:auditor-alice:doc-1");
    // Audit failure never triggers retry!
    assert_eq!(ctx.calls.load(Ordering::SeqCst), 1);

    // 2. Read-only declared error: consequential!
    let declared_err = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.read_handle,
        ReadDoc {
            id: "missing".to_owned(),
        },
    ));
    assert!(matches!(declared_err, Err(CallerError::Declared(_))));

    // 3. Direct mutation Returned: consequential!
    let wrote = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.write_handle,
        WriteDoc {
            id: "doc-2".to_owned(),
        },
    ))?;
    assert_eq!(wrote, "wrote:doc-2");

    // 4. Controlled request Proposed: consequential!
    let proposed = block_on(bound.binding.caller().request(
        &ctx,
        &fixture.write_handle,
        WriteDoc {
            id: "doc-3".to_owned(),
        },
    ))?;
    assert_eq!(proposed, json!("proposal:doc-3"));

    // 5. Read-only Denied: consequential!
    ctx.allow.store(false, Ordering::Release);
    let denied = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.read_handle,
        ReadDoc {
            id: "doc-4".to_owned(),
        },
    ));
    assert!(matches!(denied, Err(CallerError::Denied { .. })));

    let all = all_entries.lock().map_err(|_| "lock poisoned")?;
    let cons = consequential_entries.lock().map_err(|_| "lock poisoned")?;
    let errs = failing_errors.lock().map_err(|_| "lock poisoned")?;

    assert_eq!(all.len(), 5, "default AuditWhen::All records every call");
    assert!(all.iter().all(|(actor, _)| actor == "auditor-alice"));
    assert_eq!(
        cons.len(),
        4,
        "AuditWhen::Consequential skips only read-only Returned"
    );
    assert_eq!(
        errs.len(),
        5,
        "on_error surfaces every audit failure without altering outcomes"
    );
    assert_eq!(errs[0].0.message(), "audit store unavailable");
    assert!(matches!(
        &cons[0].1,
        OwnedSeamFact::Invoked {
            outcome: OwnedSeamOutcome::DeclaredError { code },
            ..
        } if code == "doc-not-found"
    ));
    assert!(matches!(
        &cons[3].1,
        OwnedSeamFact::Invoked {
            outcome: OwnedSeamOutcome::Denied { code, stage: 0 },
            ..
        } if code == "parent-denied"
    ));
    Ok(())
}

#[test]
fn seam_miss_emitted_for_disallowed_mode_stale_binding_and_revoked() -> Result<(), Box<dyn Error>> {
    let fixture = build_fixture()?;
    let tap = RecordingTap::default();
    let seen = tap.facts();
    let bound = tap_binding(
        fixture
            .bound
            .with_trust_tier(TrustTier::Untrusted)
            .with_caller_name("edge-gateway")
            .with_clock(MockClock::new(vec![
                Some(100),
                Some(200),
                Some(300),
                Some(450),
                Some(500),
                Some(700),
                Some(800),
                Some(900),
            ])),
        tap,
    );
    let ctx = HostContext::new("edge");

    // 1. Disallowed mode: request() on direct-only readDoc handle.
    let err = block_on(bound.binding.caller().request(
        &ctx,
        &fixture.read_handle,
        ReadDoc {
            id: "doc-1".to_owned(),
        },
    ));
    assert!(matches!(err, Err(RequestError::ModeNotSelected)));

    // 2. Stale binding / wrong projection handle.
    let err = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.other_read_handle,
        ReadDoc {
            id: "doc-1".to_owned(),
        },
    ));
    assert!(matches!(err, Err(CallerError::WrongProjection)));

    // 3. Revoked binding on Caller::call AND CheckedHandoff::invoke.
    assert!(bound.controller.revoke());
    let err = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.read_handle,
        ReadDoc {
            id: "doc-1".to_owned(),
        },
    ));
    assert!(matches!(err, Err(CallerError::Revoked)));

    let inv = HandoffInvocation::new(
        bound.binding.manifest(),
        fixture.read_handle.interaction_id(),
        InteractionMode::Direct,
        json!({ "id": "doc-1" }),
    )?;
    let outcome = block_on(checked_handoff(&bound.binding).invoke(inv, &ctx))?;
    assert_eq!(outcome.certainty(), InvocationCertainty::NotStarted);

    let facts = seen.lock().map_err(|_| "lock poisoned")?;
    assert_eq!(facts.len(), 4);
    let expected_reasons = [
        (SeamMissReason::DisallowedMode, Duration::from_nanos(100)),
        (SeamMissReason::StaleBinding, Duration::from_nanos(150)),
        (SeamMissReason::Revoked, Duration::from_nanos(200)),
        (SeamMissReason::Revoked, Duration::from_nanos(100)),
    ];
    for (fact, (expected_reason, expected_elapsed)) in facts.iter().zip(expected_reasons) {
        assert!(fact.to_observation(None).is_err());
        match fact {
            OwnedSeamFact::SeamMiss {
                reason,
                trust_tier,
                caller_name,
                elapsed,
                ..
            } => {
                assert_eq!(*reason, expected_reason);
                assert_eq!(*trust_tier, TrustTier::Untrusted);
                assert_eq!(caller_name.as_deref(), Some("edge-gateway"));
                assert_eq!(*elapsed, Some(expected_elapsed));
            }
            OwnedSeamFact::Invoked { .. } => return Err("expected SeamMiss".into()),
        }
    }
    let _ = fixture.request_only_write;
    Ok(())
}

#[test]
fn restriction_inherits_hooks_tracks_denial_stage_and_coordinated_emits_once()
-> Result<(), Box<dyn Error>> {
    let fixture = build_fixture()?;
    let tap = RecordingTap::default();
    let seen = tap.facts();
    let parent = coordinate_binding(
        tap_binding(
            fixture
                .bound
                .with_trust_tier(TrustTier::Authenticated)
                .with_caller_name("svc-a"),
            tap,
        ),
        PassThroughCoordinator,
    )?;

    let read = compile_interaction::<ReadDoc>()?;
    let child_proj = project([select("r", &read, ProjectionModes::Direct)?])?;
    let child_handle = child_proj.handles().get("r", &read)?;
    let child = expect_bound(restrict_binding(
        &parent.binding,
        &child_proj,
        ToggleAdmission { child: true },
    ))?;

    let ctx = HostContext::new("svc");

    // Coordinated direct call emits exactly once.
    let out = block_on(child.binding.caller().call(
        &ctx,
        &child_handle,
        ReadDoc {
            id: "ok".to_owned(),
        },
    ))?;
    assert_eq!(out, "read:svc:ok");

    // Child restriction denies at stage 1.
    ctx.allow_child.store(false, Ordering::Release);
    let denied = block_on(child.binding.caller().call(
        &ctx,
        &child_handle,
        ReadDoc {
            id: "ok".to_owned(),
        },
    ));
    assert!(matches!(denied, Err(CallerError::Denied { ref code }) if code == "child-denied"));

    // CheckedHandoff invoke also emits cleanly on inherited tap.
    ctx.allow_child.store(true, Ordering::Release);
    let inv = HandoffInvocation::new(
        child.binding.manifest(),
        child_handle.interaction_id(),
        InteractionMode::Direct,
        json!({ "id": "handoff-ok" }),
    )?;
    let handoff_outcome = block_on(checked_handoff(&child.binding).invoke(inv, &ctx))?;
    assert_eq!(handoff_outcome.certainty(), InvocationCertainty::Completed);

    let facts = seen.lock().map_err(|_| "lock poisoned")?;
    assert_eq!(facts.len(), 3, "each invocation emits exactly once");
    assert!(matches!(
        &facts[0],
        OwnedSeamFact::Invoked {
            header,
            outcome: OwnedSeamOutcome::Returned,
            ..
        } if header.alias() == "r"
            && header.trust_tier() == TrustTier::Authenticated
            && header.caller_name() == Some("svc-a")
    ));
    assert!(matches!(
        &facts[1],
        OwnedSeamFact::Invoked {
            outcome: OwnedSeamOutcome::Denied { code, stage: 1 },
            ..
        } if code == "child-denied"
    ));
    assert!(matches!(
        &facts[2],
        OwnedSeamFact::Invoked {
            outcome: OwnedSeamOutcome::Returned,
            ..
        }
    ));
    Ok(())
}

#[test]
fn panicking_tap_and_audit_sink_cannot_alter_outcome() -> Result<(), Box<dyn Error>> {
    struct PanickingTap;
    impl SeamTap for PanickingTap {
        fn on_fact(&self, _fact: &SeamFact<'_>) {
            std::panic::resume_unwind(Box::new("simulated tap panic"));
        }
    }

    struct PanickingAudit {
        errors: Arc<Mutex<Vec<AuditError>>>,
    }
    impl AuditSink<HostContext> for PanickingAudit {
        fn record<'a>(&'a self, _fact: SeamFact<'a>, _context: &'a HostContext) -> AuditFuture<'a> {
            Box::pin(async move {
                std::panic::resume_unwind(Box::new("simulated audit future panic"));
            })
        }
        fn on_error(&self, error: &AuditError, _fact: &SeamFact<'_>) {
            if let Ok(mut guard) = self.errors.lock() {
                guard.push(error.clone());
            }
        }
    }

    let fixture = build_fixture()?;
    let surviving_tap = RecordingTap::default();
    let surviving_seen = surviving_tap.facts();
    let panic_errors = Arc::new(Mutex::new(Vec::new()));
    let bound = fixture
        .bound
        .with_tap(PanickingTap)
        .with_tap(surviving_tap)
        .with_audit_sink(PanickingAudit {
            errors: Arc::clone(&panic_errors),
        });
    let ctx = HostContext::new("resilient");
    let out = block_on(bound.binding.caller().call(
        &ctx,
        &fixture.read_handle,
        ReadDoc {
            id: "doc-ok".to_owned(),
        },
    ))?;
    assert_eq!(out, "read:resilient:doc-ok");
    assert_eq!(surviving_seen.lock().map_err(|_| "lock poisoned")?.len(), 1);
    let errs = panic_errors.lock().map_err(|_| "lock poisoned")?;
    assert_eq!(errs.len(), 1);
    assert_eq!(errs[0].message(), "audit sink panicked");
    Ok(())
}

#[test]
fn system_monotonic_clock_is_monotonic_on_native() -> Result<(), Box<dyn Error>> {
    let clock = SystemMonotonicClock::new();
    let t1 = clock.now_nanos().ok_or("native clock must return Some")?;
    let t2 = clock.now_nanos().ok_or("native clock must return Some")?;
    assert!(t2 >= t1);
    Ok(())
}

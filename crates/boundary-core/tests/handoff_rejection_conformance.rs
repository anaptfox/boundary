//! Consumes `tests/conformance/v1/handoff-rejection.json` end-to-end.
#![allow(unknown_lints, clippy::unused_async_trait_impl, clippy::expect_used)]

use std::error::Error;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use boundary_core::handoff::{
    CheckedHandoff, HandoffDiagnosticCode, HandoffFaultCause, HandoffInvocation, HandoffOutcome,
    HandoffResult, HandoffTransport, HandoffTransportError, RemoteCallError, RemoteCaller,
    RemoteProtocolRejection, RemoteRequestError, TransportFault, checked_handoff,
    http_status_for_rejection_code, is_conflict_rejection_code,
};
use boundary_core::lifecycle::{
    Admission, AdmissionDecision, AdmissionRequest, BindResult, BindingManifest,
    CompiledInteraction, InteractionMode, InvocationCertainty, ProjectionModes, RequestCapability,
    RequestCapabilityFault, RequestControlDigest, RequestIdentity, bind, compile_interaction,
    direct_realization, identified_request_realization, install, project, select,
};
use boundary_core::{
    ChangeFootprint, ChangesState, Handler, Interaction, JsonCodec, PortableFault, PortableSchema,
    interaction_id,
};
use futures::executor::block_on;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct Probe {
    value: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct ProbeOut {
    echoed: String,
}

#[derive(Debug, Deserialize, PartialEq, Serialize, schemars::JsonSchema, thiserror::Error)]
#[serde(deny_unknown_fields)]
#[error("probe failed: {code}")]
struct ProbeError {
    code: String,
}

impl PortableFault for ProbeError {
    fn code(&self) -> &'static str {
        "probe.failed"
    }
}

impl Interaction for Probe {
    const ID: boundary_core::StaticInteractionId = interaction_id!("tests.handoff_rejection.probe");
    type Output = ProbeOut;
    type Error = ProbeError;
    type InputCodec = JsonCodec<Self>;
    type OutputCodec = JsonCodec<Self::Output>;
    type ErrorCodec = JsonCodec<Self::Error>;
    type Effect = ChangesState;

    fn footprint() -> ChangeFootprint {
        ChangeFootprint::new(&[], &["probe"])
    }
}

struct ProbeDirectHandler;

impl Handler<Probe, ()> for ProbeDirectHandler {
    async fn handle(&self, _context: &(), input: Probe) -> Result<ProbeOut, ProbeError> {
        Ok(ProbeOut {
            echoed: input.value,
        })
    }
}

struct ProbeRequestHandler;

impl RequestCapability<Probe, ()> for ProbeRequestHandler {
    async fn request<'a>(
        &'a self,
        _context: &'a (),
        _input: Probe,
    ) -> Result<Value, RequestCapabilityFault> {
        Ok(json!({ "accepted": true }))
    }
}

struct CountingAdmission(Arc<AtomicUsize>);

impl Admission<()> for CountingAdmission {
    async fn admit<'a>(&'a self, _request: AdmissionRequest<'a, ()>) -> AdmissionDecision {
        self.0.fetch_add(1, Ordering::SeqCst);
        AdmissionDecision::Admit
    }
}

struct ScriptedErrorTransport(HandoffTransportError);

impl HandoffTransport for ScriptedErrorTransport {
    async fn invoke(
        &self,
        _invocation: HandoffInvocation,
    ) -> Result<HandoffOutcome, HandoffTransportError> {
        Err(self.0.clone())
    }
}

struct EchoOutcomeTransport {
    certainty: InvocationCertainty,
    result: HandoffResult,
}

impl HandoffTransport for EchoOutcomeTransport {
    async fn invoke(
        &self,
        invocation: HandoffInvocation,
    ) -> Result<HandoffOutcome, HandoffTransportError> {
        let mut wire = serde_json::to_value(invocation).map_err(|_| TransportFault)?;
        let object = wire.as_object_mut().ok_or(TransportFault)?;
        object.remove("input");
        object.insert(
            "certainty".to_owned(),
            serde_json::to_value(self.certainty).map_err(|_| TransportFault)?,
        );
        object.insert(
            "result".to_owned(),
            serde_json::to_value(&self.result).map_err(|_| TransportFault)?,
        );
        serde_json::from_value(wire).map_err(|_| HandoffTransportError::Transport(TransportFault))
    }
}

struct CheckedLoopback<'a, A: Admission<()>> {
    checked: CheckedHandoff<'a, (), A>,
}

impl<A: Admission<()>> HandoffTransport for CheckedLoopback<'_, A> {
    async fn invoke(
        &self,
        invocation: HandoffInvocation,
    ) -> Result<HandoffOutcome, HandoffTransportError> {
        self.checked
            .invoke(invocation, &())
            .await
            .map_err(HandoffTransportError::from)
    }
}

fn vector() -> Result<Value, Box<dyn Error>> {
    Ok(serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/handoff-rejection.json"
    ))?)
}

fn diagnostic_enum_for_wire(code: &str) -> HandoffDiagnosticCode {
    match code {
        "STALE_BINDING" => HandoffDiagnosticCode::StaleBinding,
        "STALE_INSTALLATION" => HandoffDiagnosticCode::StaleInstallation,
        "STALE_CONTRACT" => HandoffDiagnosticCode::StaleContract,
        "STALE_REALIZATION" => HandoffDiagnosticCode::StaleRealization,
        "INTERACTION_NOT_EXPOSED" => HandoffDiagnosticCode::InteractionNotExposed,
        "MODE_NOT_EXPOSED" => HandoffDiagnosticCode::ModeNotExposed,
        "INVALID_INVOCATION" => HandoffDiagnosticCode::InvalidInvocation,
        "UNSUPPORTED_VERSION" => HandoffDiagnosticCode::UnsupportedVersion,
        "INVALID_REQUEST" => HandoffDiagnosticCode::InvalidRequest,
        "INVALID_OUTCOME" => HandoffDiagnosticCode::InvalidOutcome,
        other => unreachable!("unreviewed diagnostic code in vector: {other}"),
    }
}

fn cause_for(name: &str) -> HandoffFaultCause {
    match name {
        "idempotency-conflict" => HandoffFaultCause::IdempotencyConflict,
        "idempotency-fenced" => HandoffFaultCause::IdempotencyFenced,
        "precondition-failed" => HandoffFaultCause::PreconditionFailed,
        other => unreachable!("unreviewed fault cause in vector: {other}"),
    }
}

struct Fixture {
    interaction: CompiledInteraction<Probe>,
    handle: boundary_core::lifecycle::ProjectionHandle<Probe>,
    bound: Box<boundary_core::lifecycle::Bound<(), CountingAdmission>>,
}

fn build_fixture(admissions: &Arc<AtomicUsize>) -> Result<Fixture, Box<dyn Error>> {
    let interaction = compile_interaction::<Probe>()?;
    let projection = project([select(
        "probe",
        &interaction,
        ProjectionModes::DirectAndRequest,
    )?])?;
    let preview_schema = PortableSchema::from_value(json!({
        "type": "object",
        "properties": { "accepted": { "type": "boolean" } },
        "required": ["accepted"],
        "additionalProperties": false
    }))?;
    let installation = install(
        boundary_core::lifecycle::InstallationId::new("inst:handoff-rejection:1")?,
        [
            direct_realization(
                &interaction,
                boundary_core::lifecycle::RealizationId::new("rel:handoff-rejection:direct:1")?,
                ProbeDirectHandler,
            ),
            identified_request_realization(
                &interaction,
                boundary_core::lifecycle::RealizationId::new("rel:handoff-rejection:request:1")?,
                RequestIdentity::new(
                    RequestControlDigest::parse(format!("sha256:{}", "a".repeat(64)))?,
                    preview_schema,
                ),
                ProbeRequestHandler,
            ),
        ],
    )?;
    let bound = match bind(
        &projection,
        &installation.installation,
        CountingAdmission(Arc::clone(admissions)),
    ) {
        BindResult::Bound(bound) => bound,
        BindResult::Unrealized(report) => {
            return Err(format!("fixture unrealized: {:?}", report.issues()).into());
        }
    };
    let handle = projection.handles().get("probe", &interaction)?;
    Ok(Fixture {
        interaction,
        handle,
        bound,
    })
}

fn invoke_and_assert_wire_code<A: Admission<()>>(
    checked: &CheckedHandoff<'_, (), A>,
    wire: &Value,
    expected_code: &str,
) -> Result<(), Box<dyn Error>> {
    let err = match HandoffInvocation::from_wire_bytes(&serde_json::to_vec(wire)?) {
        Ok(invocation) => block_on(checked.invoke(invocation, &()))
            .err()
            .ok_or_else(|| format!("expected rejection {expected_code}"))?,
        Err(err) => err,
    };
    assert_eq!(err.code().wire_code(), expected_code);
    let rejection = RemoteProtocolRejection::from(err);
    assert_eq!(rejection.code(), expected_code);
    assert_eq!(rejection.certainty(), InvocationCertainty::NotStarted);
    Ok(())
}

#[test]
fn conflict_rule_and_diagnostic_codes_match_reviewed_vector() -> Result<(), Box<dyn Error>> {
    let vec = vector()?;
    let rule = &vec["conflictRule"];
    let conflict_status = u16::try_from(rule["status"].as_u64().ok_or("status")?)?;
    let otherwise_status = u16::try_from(rule["otherwise"].as_u64().ok_or("otherwise")?)?;

    for prefix in rule["codePrefixes"].as_array().ok_or("codePrefixes")? {
        let prefix = prefix.as_str().ok_or("prefix")?;
        let synthetic = format!("{prefix}FUTURE_EXTENSION");
        assert!(is_conflict_rejection_code(&synthetic));
        assert_eq!(http_status_for_rejection_code(&synthetic), conflict_status);
    }
    for code in rule["codes"].as_array().ok_or("codes")? {
        let code = code.as_str().ok_or("code")?;
        assert!(is_conflict_rejection_code(code));
        assert_eq!(http_status_for_rejection_code(code), conflict_status);
    }
    assert!(!is_conflict_rejection_code("INVALID_INVOCATION"));
    assert_eq!(
        http_status_for_rejection_code("INVALID_INVOCATION"),
        otherwise_status
    );

    let codes = vec["diagnosticCodes"].as_array().ok_or("diagnosticCodes")?;
    assert_ne!(
        codes.as_slice(),
        [] as [Value; 0],
        "diagnosticCodes must not be empty"
    );
    for entry in codes {
        let code = entry["code"].as_str().ok_or("code")?;
        let path = entry["path"].as_str().ok_or("path")?;
        let is_conflict = entry["isConflict"].as_bool().ok_or("isConflict")?;
        let expected_status = u16::try_from(entry["httpStatus"].as_u64().ok_or("httpStatus")?)?;
        let certainty = entry["certainty"].as_str().ok_or("certainty")?;
        let forward_compat = entry
            .get("forwardCompat")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        assert_eq!(certainty, "not-started");
        if !forward_compat {
            let variant = diagnostic_enum_for_wire(code);
            assert_eq!(variant.wire_code(), code);
        }
        assert_eq!(is_conflict_rejection_code(code), is_conflict, "{code}");
        assert_eq!(
            http_status_for_rejection_code(code),
            expected_status,
            "{code}"
        );

        let rejection = RemoteProtocolRejection::new(code, path)?;
        assert_eq!(rejection.code(), code);
        assert_eq!(rejection.path(), path);
        assert_eq!(rejection.is_conflict(), is_conflict, "{code}");
        assert_eq!(rejection.http_status(), expected_status, "{code}");
        assert_eq!(rejection.certainty(), InvocationCertainty::NotStarted);
        assert_eq!(rejection.issues(), []);
    }

    assert_eq!(
        HandoffDiagnosticCode::InvalidOutcome.wire_code(),
        "INVALID_OUTCOME"
    );
    assert_eq!(
        HandoffDiagnosticCode::InvalidEnvelope.wire_code(),
        "INVALID_INVOCATION"
    );
    Ok(())
}

#[test]
fn checked_handoff_pre_dispatch_rejections_emit_canonical_wire_codes() -> Result<(), Box<dyn Error>>
{
    let admissions = Arc::new(AtomicUsize::new(0));
    let Fixture {
        interaction,
        handle,
        bound,
    } = build_fixture(&admissions)?;
    let manifest: &BindingManifest = bound.binding.manifest();
    let checked = checked_handoff(&bound.binding);

    let base_inv = HandoffInvocation::new(
        manifest,
        interaction.interaction_id(),
        InteractionMode::Direct,
        json!({ "value": "ok" }),
    )?;
    let base_wire = serde_json::to_value(&base_inv)?;

    let mut stale_binding = base_wire.clone();
    stale_binding["bindingDigest"] = json!(format!("sha256:{}", "f".repeat(64)));
    invoke_and_assert_wire_code(&checked, &stale_binding, "STALE_BINDING")?;

    let mut stale_install = base_wire.clone();
    stale_install["installationId"] = json!("inst:other:1");
    invoke_and_assert_wire_code(&checked, &stale_install, "STALE_INSTALLATION")?;

    let mut stale_contract = base_wire.clone();
    stale_contract["expectedContractDigest"] = json!(format!("sha256:{}", "e".repeat(64)));
    invoke_and_assert_wire_code(&checked, &stale_contract, "STALE_CONTRACT")?;

    let mut stale_realization = base_wire.clone();
    stale_realization["realizationId"] = json!("rel:other:1");
    invoke_and_assert_wire_code(&checked, &stale_realization, "STALE_REALIZATION")?;

    let mut missing_interaction = base_wire.clone();
    missing_interaction["interactionId"] = json!("tests.handoff_rejection.unknown");
    invoke_and_assert_wire_code(&checked, &missing_interaction, "INTERACTION_NOT_EXPOSED")?;

    let mut unsupported_version = base_wire.clone();
    unsupported_version["version"] = json!(2);
    invoke_and_assert_wire_code(&checked, &unsupported_version, "UNSUPPORTED_VERSION")?;

    let mut invalid_direct_meta = base_wire;
    invalid_direct_meta["requestMeta"] = json!({ "idempotencyKey": "k-1" });
    invoke_and_assert_wire_code(&checked, &invalid_direct_meta, "INVALID_INVOCATION")?;

    // Mode not exposed: project direct-only, send request-mode invocation.
    let direct_only_proj = project([select("probe", &interaction, ProjectionModes::Direct)?])?;
    let direct_only_install = install(
        boundary_core::lifecycle::InstallationId::new("inst:direct-only:1")?,
        [direct_realization(
            &interaction,
            boundary_core::lifecycle::RealizationId::new("rel:direct-only:1")?,
            ProbeDirectHandler,
        )],
    )?;
    let direct_only_bound = match bind(
        &direct_only_proj,
        &direct_only_install.installation,
        CountingAdmission(Arc::clone(&admissions)),
    ) {
        BindResult::Bound(b) => b,
        BindResult::Unrealized(_) => return Err("direct_only unrealized".into()),
    };
    let mut wrong_mode = serde_json::to_value(HandoffInvocation::new(
        direct_only_bound.binding.manifest(),
        interaction.interaction_id(),
        InteractionMode::Direct,
        json!({ "value": "ok" }),
    )?)?;
    wrong_mode["mode"] = json!("request");
    invoke_and_assert_wire_code(
        &checked_handoff(&direct_only_bound.binding),
        &wrong_mode,
        "MODE_NOT_EXPOSED",
    )?;

    // Also verify loopback HandoffTransport preserves NotStarted when CheckedHandoff rejects.
    let direct_only_caller = RemoteCaller::new(
        manifest.clone(),
        CheckedLoopback {
            checked: checked_handoff(&direct_only_bound.binding),
        },
    );
    let err = block_on(direct_only_caller.call(
        &handle,
        Probe {
            value: "stale".to_owned(),
        },
    ))
    .err()
    .ok_or("expected WrongBinding or Rejected")?;
    assert_eq!(err.certainty(), InvocationCertainty::NotStarted);

    assert_eq!(admissions.load(Ordering::SeqCst), 0);
    Ok(())
}

#[test]
fn issues_preservation_cases_match_reviewed_vector() -> Result<(), Box<dyn Error>> {
    let vec = vector()?;
    let admissions = Arc::new(AtomicUsize::new(0));
    let Fixture { bound, handle, .. } = build_fixture(&admissions)?;
    let manifest = bound.binding.manifest().clone();

    let cases = vec["issuesPreservationCases"]
        .as_array()
        .ok_or("issuesPreservationCases")?;
    assert_eq!(cases.len(), 3);

    for case in cases {
        let name = case["name"].as_str().ok_or("name")?;
        let envelope = &case["envelope"];
        let expected = &case["expected"];

        let rejection = RemoteProtocolRejection::from_wire_envelope(envelope)
            .map_err(|_| format!("case {name} failed to parse protocol rejection"))?;
        assert_eq!(
            rejection.code(),
            expected["code"].as_str().ok_or("code")?,
            "{name}"
        );
        assert_eq!(
            rejection.path(),
            expected["path"].as_str().ok_or("path")?,
            "{name}"
        );
        assert_eq!(
            rejection.is_conflict(),
            expected["isConflict"].as_bool().ok_or("isConflict")?,
            "{name}"
        );
        assert_eq!(expected["certainty"].as_str(), Some("not-started"));
        assert_eq!(
            rejection.certainty(),
            InvocationCertainty::NotStarted,
            "{name}"
        );

        if let Some(expected_issues) = expected.get("issues").and_then(Value::as_array) {
            assert_eq!(rejection.issues().len(), expected_issues.len(), "{name}");
            for (actual, exp) in rejection.issues().iter().zip(expected_issues.iter()) {
                assert_eq!(actual.path(), exp["path"].as_str().ok_or("issue.path")?);
                assert_eq!(
                    actual.message(),
                    exp["message"].as_str().ok_or("issue.message")?
                );
            }
        } else {
            assert_eq!(expected["hasIssues"].as_bool(), Some(false), "{name}");
            assert_eq!(rejection.issues(), [], "{name}");
        }

        let transport_err = HandoffTransportError::from_wire_envelope(envelope);
        assert_eq!(
            transport_err,
            HandoffTransportError::Rejected(rejection.clone()),
            "{name}"
        );

        let caller = RemoteCaller::new(manifest.clone(), ScriptedErrorTransport(transport_err));
        let call_err = block_on(caller.call(
            &handle,
            Probe {
                value: "v".to_owned(),
            },
        ))
        .err()
        .ok_or("expected call error")?;
        match call_err {
            RemoteCallError::Rejected(actual) => {
                assert_eq!(actual, rejection, "{name}");
                assert_eq!(
                    actual.certainty(),
                    InvocationCertainty::NotStarted,
                    "{name}"
                );
            }
            other => return Err(format!("case {name}: expected Rejected, got {other:?}").into()),
        }

        let req_err = block_on(caller.request(
            &handle,
            Probe {
                value: "v".to_owned(),
            },
        ))
        .err()
        .ok_or("expected request error")?;
        match req_err {
            RemoteRequestError::Rejected(actual) => {
                assert_eq!(actual, rejection, "{name}");
                assert_eq!(
                    actual.certainty(),
                    InvocationCertainty::NotStarted,
                    "{name}"
                );
            }
            other => return Err(format!("case {name}: expected Rejected, got {other:?}").into()),
        }
    }
    Ok(())
}

fn assert_client_certainty_case(
    manifest: &BindingManifest,
    handle: &boundary_core::lifecycle::ProjectionHandle<Probe>,
    case: &Value,
) -> Result<(), Box<dyn Error>> {
    let name = case["name"].as_str().ok_or("name")?;
    let wire = &case["wireRejection"];
    let expected_variant = case["expectedClientVariant"]
        .as_str()
        .ok_or("expectedClientVariant")?;
    let expected_certainty = case["expectedCertainty"]
        .as_str()
        .ok_or("expectedCertainty")?;

    if case
        .get("expectedPathOmitted")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        assert!(wire.get("path").is_none(), "{name}: path must be omitted");
    }

    let transport_err = HandoffTransportError::from_wire_rejection(wire);
    let caller = RemoteCaller::new(
        manifest.clone(),
        ScriptedErrorTransport(transport_err.clone()),
    );
    let call_err = block_on(caller.call(
        handle,
        Probe {
            value: "v".to_owned(),
        },
    ))
    .err()
    .ok_or("expected call error")?;
    let req_err = block_on(caller.request(
        handle,
        Probe {
            value: "v".to_owned(),
        },
    ))
    .err()
    .ok_or("expected request error")?;

    match expected_variant {
        "RemoteProtocolRejection" => {
            assert_eq!(expected_certainty, "not-started", "{name}");
            assert_eq!(
                transport_err.certainty(),
                InvocationCertainty::NotStarted,
                "{name}"
            );
            assert_eq!(
                call_err.certainty(),
                InvocationCertainty::NotStarted,
                "{name}"
            );
            assert_eq!(
                req_err.certainty(),
                InvocationCertainty::NotStarted,
                "{name}"
            );

            let RemoteCallError::Rejected(call_rej) = call_err else {
                return Err(format!("{name}: degraded to non-Rejected: {call_err:?}").into());
            };
            let RemoteRequestError::Rejected(req_rej) = req_err else {
                return Err(format!("{name}: degraded to non-Rejected: {req_err:?}").into());
            };
            assert_eq!(
                call_rej.code(),
                wire["code"].as_str().ok_or("wire.code")?,
                "{name}"
            );
            assert_eq!(call_rej, req_rej, "{name}");
            if let Some(expected_conflict) = case.get("expectedIsConflict").and_then(Value::as_bool)
            {
                assert_eq!(call_rej.is_conflict(), expected_conflict, "{name}");
            }
        }
        "TransportFault" => {
            assert_eq!(expected_certainty, "unknown", "{name}");
            assert_eq!(
                transport_err,
                HandoffTransportError::Transport(TransportFault),
                "{name}"
            );
            assert_eq!(transport_err.certainty(), InvocationCertainty::Unknown);
            assert!(matches!(
                call_err,
                RemoteCallError::Transport(TransportFault)
            ));
            assert_eq!(call_err.certainty(), InvocationCertainty::Unknown, "{name}");
            assert!(matches!(
                req_err,
                RemoteRequestError::Transport(TransportFault)
            ));
            assert_eq!(req_err.certainty(), InvocationCertainty::Unknown, "{name}");
        }
        other => return Err(format!("unknown expectedClientVariant {other}").into()),
    }
    Ok(())
}

#[test]
fn client_certainty_cases_match_reviewed_vector() -> Result<(), Box<dyn Error>> {
    let vec = vector()?;
    let admissions = Arc::new(AtomicUsize::new(0));
    let Fixture { bound, handle, .. } = build_fixture(&admissions)?;
    let manifest = bound.binding.manifest();

    let cases = vec["clientCertaintyCases"]
        .as_array()
        .ok_or("clientCertaintyCases")?;
    assert_eq!(cases.len(), 6);
    for case in cases {
        assert_client_certainty_case(manifest, &handle, case)?;
    }
    Ok(())
}

#[test]
fn request_outcome_conflict_mappings_preserve_not_started_certainty() -> Result<(), Box<dyn Error>>
{
    let vec = vector()?;
    let admissions = Arc::new(AtomicUsize::new(0));
    let Fixture { bound, handle, .. } = build_fixture(&admissions)?;
    let manifest = bound.binding.manifest().clone();

    let mappings = vec["requestOutcomeConflictMappings"]
        .as_array()
        .ok_or("requestOutcomeConflictMappings")?;
    assert_eq!(mappings.len(), 3);

    for mapping in mappings {
        let outcome_cause = mapping["outcomeCause"].as_str().ok_or("outcomeCause")?;
        let expected_kind = mapping["outcomeResultKind"]
            .as_str()
            .ok_or("outcomeResultKind")?;
        let expected_certainty = mapping["certainty"].as_str().ok_or("certainty")?;
        assert_eq!(expected_kind, "fault");
        assert_eq!(expected_certainty, "not-started");

        let cause = cause_for(outcome_cause);
        let caller = RemoteCaller::new(
            manifest.clone(),
            EchoOutcomeTransport {
                certainty: InvocationCertainty::NotStarted,
                result: HandoffResult::Fault {
                    cause,
                    issues: Vec::new(),
                },
            },
        );
        let err = block_on(caller.request(
            &handle,
            Probe {
                value: "req".to_owned(),
            },
        ))
        .err()
        .ok_or("expected fault")?;
        assert_eq!(
            err,
            RemoteRequestError::Fault {
                cause,
                certainty: InvocationCertainty::NotStarted,
            }
        );
        assert_eq!(err.certainty(), InvocationCertainty::NotStarted);

        // Must be rejected if paired with direct mode or unknown certainty.
        let invalid_certainty = EchoOutcomeTransport {
            certainty: InvocationCertainty::Unknown,
            result: HandoffResult::Fault {
                cause,
                issues: Vec::new(),
            },
        };
        let bad_caller = RemoteCaller::new(manifest.clone(), invalid_certainty);
        let bad_err = block_on(bad_caller.request(
            &handle,
            Probe {
                value: "req".to_owned(),
            },
        ))
        .err()
        .ok_or("expected transport/invalid error")?;
        assert_eq!(bad_err.certainty(), InvocationCertainty::Unknown);

        // Request-only causes are illegal in direct mode.
        let direct_inv = HandoffInvocation::new(
            &manifest,
            handle.interaction_id(),
            InteractionMode::Direct,
            json!({ "value": "direct" }),
        )?;
        let direct_wire = serde_json::json!({
            "version": 1,
            "bindingDigest": manifest.binding_digest(),
            "installationId": manifest.installation_id(),
            "interactionId": direct_inv.interaction_id(),
            "expectedContractDigest": manifest.interactions()[0].expected_contract_digest(),
            "actualContractDigest": manifest.interactions()[0].actual_contract_digest(),
            "mode": "direct",
            "realizationId": manifest.interactions()[0].realization_id(),
            "certainty": "not-started",
            "result": { "kind": "fault", "cause": outcome_cause }
        });
        assert!(HandoffOutcome::from_wire_bytes(&serde_json::to_vec(&direct_wire)?).is_err());
    }
    Ok(())
}

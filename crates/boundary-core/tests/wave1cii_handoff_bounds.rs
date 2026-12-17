// Synchronous fixture handlers retain the async authoring form used by hosts.
// unknown_lints keeps this new Clippy allowance compatible with the Rust 1.88 floor.
#![allow(unknown_lints, clippy::unused_async_trait_impl)]

//! Conformance and admission-hardening proofs for Handoff structural bounds (Wave 1C-ii).

use std::{
    error::Error,
    sync::atomic::{AtomicUsize, Ordering},
};

use boundary_core::{
    ChangeFootprint, ChangesState, Handler, Interaction, NoError, PortableSchema, WireCodec,
    WireError,
    handoff::{
        DEFAULT_MAX_CONTAINER_ENTRIES, DEFAULT_MAX_JSON_DEPTH, DEFAULT_MAX_PAYLOAD_BYTES,
        DEFAULT_MAX_STRING_LENGTH, DEFAULT_MAX_TOTAL_NODES, HandoffBoundsError,
        HandoffDiagnosticCode, HandoffInvocation, HandoffLimits, HandoffOutcome, HandoffTransport,
        HandoffTransportError, RemoteCallError, RemoteCaller, TransportFault, checked_handoff,
        checked_handoff_with_limits, guard_raw_wire_bytes, guard_raw_wire_str,
        guard_untrusted_value, parse_bounded_json,
    },
    interaction_id,
    lifecycle::{
        Admission, AdmissionDecision, AdmissionRequest, BindResult, InstallationId,
        InteractionMode, InvocationCertainty, ProjectionModes, RealizationId, admit_all, bind,
        compile_interaction, direct_realization, install, project, select,
    },
};
use futures::executor::block_on;
use serde_json::{Map, Value, json};

fn build_nested_object_value(depth: usize) -> Value {
    let mut current = Value::Null;
    for _ in 0..depth {
        let mut map = Map::new();
        map.insert("a".to_owned(), current);
        current = Value::Object(map);
    }
    current
}

fn build_nested_object_json(depth: usize) -> String {
    let mut out = String::with_capacity(depth.saturating_mul(7).saturating_add(4));
    for _ in 0..depth {
        out.push_str("{\"a\":");
    }
    out.push_str("null");
    for _ in 0..depth {
        out.push('}');
    }
    out
}

/// Iteratively dismantles a deeply nested `serde_json::Value` so dropping it
/// cannot overflow the Rust test-thread stack.
fn drop_value_iteratively(root: Value) {
    let mut stack = vec![root];
    while let Some(current) = stack.pop() {
        match current {
            Value::Array(items) => {
                for item in items {
                    stack.push(item);
                }
            }
            Value::Object(entries) => {
                for (_, child) in entries {
                    stack.push(child);
                }
            }
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
        }
    }
}

fn generate_case_inputs(spec: &Value) -> Result<(String, Value), Box<dyn Error>> {
    let kind = spec["kind"].as_str().ok_or("generate.kind missing")?;
    match kind {
        "nested-object" => {
            let depth = usize::try_from(
                spec["depth"]
                    .as_u64()
                    .ok_or("generate.depth must be non-negative integer")?,
            )?;
            Ok((
                build_nested_object_json(depth),
                build_nested_object_value(depth),
            ))
        }
        "wide-object" => {
            let keys = usize::try_from(
                spec["keys"]
                    .as_u64()
                    .ok_or("generate.keys must be non-negative integer")?,
            )?;
            let mut map = Map::new();
            for index in 0..keys {
                map.insert(format!("k{index}"), json!(index));
            }
            let value = Value::Object(map);
            let raw = serde_json::to_string(&value)?;
            Ok((raw, value))
        }
        "wide-array" => {
            let length = usize::try_from(
                spec["length"]
                    .as_u64()
                    .ok_or("generate.length must be non-negative integer")?,
            )?;
            let value = Value::Array((0..length).map(|index| json!(index)).collect());
            let raw = serde_json::to_string(&value)?;
            Ok((raw, value))
        }
        "matrix" => {
            let rows = usize::try_from(
                spec["rows"]
                    .as_u64()
                    .ok_or("generate.rows must be non-negative integer")?,
            )?;
            let cols = usize::try_from(
                spec["cols"]
                    .as_u64()
                    .ok_or("generate.cols must be non-negative integer")?,
            )?;
            let matrix: Vec<Value> = (0..rows)
                .map(|row| Value::Array((0..cols).map(|col| json!(row * cols + col)).collect()))
                .collect();
            let value = Value::Array(matrix);
            let raw = serde_json::to_string(&value)?;
            Ok((raw, value))
        }
        other => Err(format!("unsupported generate.kind: {other}").into()),
    }
}

#[test]
fn conformance_defaults_and_invalid_limits_match_v1_vector() -> Result<(), Box<dyn Error>> {
    let vector: Value = serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/handoff-bounds.json"
    ))?;
    assert_eq!(vector["version"], json!(1));

    let expected_defaults: HandoffLimits = serde_json::from_value(vector["defaults"].clone())?;
    assert_eq!(expected_defaults, HandoffLimits::DEFAULT);
    assert_eq!(expected_defaults, HandoffLimits::default());
    assert_eq!(
        expected_defaults.max_payload_bytes(),
        DEFAULT_MAX_PAYLOAD_BYTES
    );
    assert_eq!(expected_defaults.max_json_depth(), DEFAULT_MAX_JSON_DEPTH);
    assert_eq!(
        expected_defaults.max_container_entries(),
        DEFAULT_MAX_CONTAINER_ENTRIES
    );
    assert_eq!(
        expected_defaults.max_string_length(),
        DEFAULT_MAX_STRING_LENGTH
    );
    assert_eq!(expected_defaults.max_total_nodes(), DEFAULT_MAX_TOTAL_NODES);

    let invalid_limits = vector["invalidLimits"]
        .as_array()
        .ok_or("invalidLimits must be an array")?;
    assert_eq!(invalid_limits.len(), 5);
    for entry in invalid_limits {
        let name = entry["name"]
            .as_str()
            .ok_or("invalidLimits entry missing name")?;
        let parsed = serde_json::from_value::<HandoffLimits>(entry["limits"].clone());
        assert!(
            parsed.is_err(),
            "invalid limit case `{name}` must be rejected"
        );
    }

    assert_eq!(
        HandoffLimits::new(0, 1, 1, 1, 1),
        Err(HandoffBoundsError::InvalidLimits {
            field: "maxPayloadBytes"
        })
    );
    assert_eq!(
        HandoffLimits::new(1, 0, 1, 1, 1),
        Err(HandoffBoundsError::InvalidLimits {
            field: "maxJsonDepth"
        })
    );
    assert_eq!(
        HandoffLimits::new(1, 1, 0, 1, 1),
        Err(HandoffBoundsError::InvalidLimits {
            field: "maxContainerEntries"
        })
    );
    assert_eq!(
        HandoffLimits::new(1, 1, 1, 0, 1),
        Err(HandoffBoundsError::InvalidLimits {
            field: "maxStringLength"
        })
    );
    assert_eq!(
        HandoffLimits::new(1, 1, 1, 1, 0),
        Err(HandoffBoundsError::InvalidLimits {
            field: "maxTotalNodes"
        })
    );
    Ok(())
}

#[test]
fn conformance_v1_handoff_bounds_cases_all_pass() -> Result<(), Box<dyn Error>> {
    let vector: Value = serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/handoff-bounds.json"
    ))?;
    let cases = vector["cases"].as_array().ok_or("cases must be an array")?;
    assert_eq!(cases.len(), 10);

    for case in cases {
        let name = case["name"].as_str().ok_or("case missing name")?;
        let limits: HandoffLimits = serde_json::from_value(case["limits"].clone())?;
        let accepted = case["accepted"].as_bool().ok_or("case missing accepted")?;
        let expected_code = case["code"].as_str();

        if let Some(raw_json) = case["rawJson"].as_str() {
            let parsed = parse_bounded_json(raw_json.as_bytes(), limits);
            if accepted {
                let value = parsed.map_err(|err| format!("{name}: expected accept, got {err}"))?;
                assert!(
                    guard_raw_wire_bytes(raw_json.as_bytes(), limits).is_ok(),
                    "{name}: raw bytes should pass"
                );
                assert!(
                    guard_raw_wire_str(raw_json, limits).is_ok(),
                    "{name}: raw str should pass"
                );
                assert!(
                    guard_untrusted_value(&value, limits).is_ok(),
                    "{name}: parsed value should pass"
                );
                if name == "proto-key-preserved-as-data" {
                    assert_eq!(value.get("__proto__"), Some(&json!({ "safe": true })));
                }
            } else {
                let err = parsed
                    .err()
                    .ok_or_else(|| format!("{name}: expected rejection"))?;
                assert_eq!(Some(err.code()), expected_code, "{name}");
                if expected_code == Some("PAYLOAD_TOO_LARGE") {
                    let bytes_err = guard_raw_wire_bytes(raw_json.as_bytes(), limits)
                        .err()
                        .ok_or_else(|| format!("{name}: guard_raw_wire_bytes must reject"))?;
                    assert_eq!(bytes_err.code(), "PAYLOAD_TOO_LARGE", "{name}");
                    let str_err = guard_raw_wire_str(raw_json, limits)
                        .err()
                        .ok_or_else(|| format!("{name}: guard_raw_wire_str must reject"))?;
                    assert_eq!(str_err.code(), "PAYLOAD_TOO_LARGE", "{name}");
                }
            }
        } else if let Some(payload) = case.get("payload") {
            let raw = serde_json::to_string(payload)?;
            let wire_result = parse_bounded_json(raw.as_bytes(), limits);
            let value_result = guard_untrusted_value(payload, limits);
            if accepted {
                assert!(wire_result.is_ok(), "{name}: wire parse must accept");
                assert!(value_result.is_ok(), "{name}: value guard must accept");
            } else {
                let wire_err = wire_result
                    .err()
                    .ok_or_else(|| format!("{name}: wire parse must reject"))?;
                assert_eq!(Some(wire_err.code()), expected_code, "{name}");
                let val_err = value_result
                    .err()
                    .ok_or_else(|| format!("{name}: value guard must reject"))?;
                assert_eq!(Some(val_err.code()), expected_code, "{name}");
            }
        } else if let Some(generate) = case.get("generate") {
            let (raw, value) = generate_case_inputs(generate)?;
            let wire_result = parse_bounded_json(raw.as_bytes(), limits);
            let value_result = guard_untrusted_value(&value, limits);
            drop_value_iteratively(value);

            if accepted {
                assert!(wire_result.is_ok(), "{name}: wire parse must accept");
                assert!(value_result.is_ok(), "{name}: value guard must accept");
            } else {
                let wire_err = wire_result
                    .err()
                    .ok_or_else(|| format!("{name}: wire parse must reject"))?;
                assert_eq!(Some(wire_err.code()), expected_code, "{name}");
                let val_err = value_result
                    .err()
                    .ok_or_else(|| format!("{name}: value guard must reject"))?;
                assert_eq!(Some(val_err.code()), expected_code, "{name}");
            }
        } else {
            return Err(format!("{name}: missing rawJson, payload, or generate").into());
        }
    }

    Ok(())
}

#[test]
fn iterative_walker_handles_depth_5000_without_stack_overflow() -> Result<(), Box<dyn Error>> {
    let deep = build_nested_object_value(5_000);
    let allow_deep = HandoffLimits::new(1_048_576, 6_000, 1_000, 65_536, 10_000)?;
    assert!(guard_untrusted_value(&deep, allow_deep).is_ok());

    let reject_deep = HandoffLimits::new(1_048_576, 4_999, 1_000, 65_536, 10_000)?;
    assert_eq!(
        guard_untrusted_value(&deep, reject_deep),
        Err(HandoffBoundsError::PayloadTooDeep { limit: 4_999 })
    );
    drop_value_iteratively(deep);
    Ok(())
}

#[test]
fn parser_and_walker_edge_cases_are_exact() -> Result<(), Box<dyn Error>> {
    let limits = HandoffLimits::new(128, 1, 4, 32, 16)?;

    // Braces and escaped quotes inside JSON strings do not increase nesting depth.
    let string_with_braces = br#"{"text":"{{{{[[[[\"\\\\\""}"#;
    let parsed = parse_bounded_json(string_with_braces, limits)?;
    assert_eq!(parsed["text"], json!("{{{{[[[[\"\\\\\""));

    // Object keys exceeding max_string_length are rejected.
    let key_limits = HandoffLimits::new(128, 4, 4, 4, 16)?;
    assert_eq!(
        parse_bounded_json(br#"{"longkey":1}"#, key_limits),
        Err(HandoffBoundsError::PayloadStringTooLong {
            actual: 7,
            limit: 4
        })
    );

    // Oversized invalid UTF-8 rejects as PayloadTooLarge before UTF-8 decoding.
    let tiny_limits = HandoffLimits::new(4, 4, 4, 4, 16)?;
    let bad_utf8 = [0xff_u8; 8];
    assert_eq!(
        parse_bounded_json(&bad_utf8, tiny_limits),
        Err(HandoffBoundsError::PayloadTooLarge {
            actual: 8,
            limit: 4
        })
    );
    assert_eq!(
        parse_bounded_json(&[0xff_u8, 0xfe_u8], tiny_limits),
        Err(HandoffBoundsError::InvalidJson)
    );

    // Deep nesting beyond serde_json's internal 128 limit maps cleanly to PayloadTooDeep.
    let high_depth_limits = HandoffLimits::new(1_048_576, 256, 1_000, 65_536, 10_000)?;
    let depth_200 = build_nested_object_json(200);
    assert_eq!(
        parse_bounded_json(depth_200.as_bytes(), high_depth_limits),
        Err(HandoffBoundsError::PayloadTooDeep { limit: 256 })
    );

    Ok(())
}

#[derive(Debug)]
struct AnyPayload(Value);

struct AnyPayloadCodec;

impl WireCodec<AnyPayload> for AnyPayloadCodec {
    fn schema() -> Result<PortableSchema, WireError> {
        PortableSchema::from_value(json!({ "type": "object" }))
            .map_err(|error| WireError::Schema(error.to_string()))
    }

    fn encode(value: &AnyPayload) -> Result<Value, WireError> {
        Ok(value.0.clone())
    }

    fn decode(value: Value) -> Result<AnyPayload, WireError> {
        Ok(AnyPayload(value))
    }
}

struct BoundedEcho;

impl Interaction for BoundedEcho {
    const ID: boundary_core::StaticInteractionId = interaction_id!("tests.handoff.bounded_echo");

    type Output = AnyPayload;
    type Error = NoError;
    type Effect = ChangesState;
    type InputCodec = AnyPayloadCodec;
    type OutputCodec = AnyPayloadCodec;
    type ErrorCodec = NoError;

    fn footprint() -> ChangeFootprint {
        ChangeFootprint::new(&["echo"], &["echo"])
    }
}

#[derive(Default)]
struct CountingContext {
    admissions: AtomicUsize,
    executions: AtomicUsize,
}

struct CountingAdmission;

impl Admission<CountingContext> for CountingAdmission {
    async fn admit<'a>(
        &'a self,
        request: AdmissionRequest<'a, CountingContext>,
    ) -> AdmissionDecision {
        request.context().admissions.fetch_add(1, Ordering::SeqCst);
        AdmissionDecision::Admit
    }
}

struct BoundedEchoHandler;

impl Handler<BoundedEcho, CountingContext> for BoundedEchoHandler {
    async fn handle(
        &self,
        context: &CountingContext,
        _interaction: BoundedEcho,
    ) -> Result<AnyPayload, NoError> {
        context.executions.fetch_add(1, Ordering::SeqCst);
        Ok(AnyPayload(json!({ "ok": true })))
    }
}

impl WireCodec<BoundedEcho> for AnyPayloadCodec {
    fn schema() -> Result<PortableSchema, WireError> {
        PortableSchema::from_value(json!({ "type": "object" }))
            .map_err(|error| WireError::Schema(error.to_string()))
    }

    fn encode(_value: &BoundedEcho) -> Result<Value, WireError> {
        Ok(json!({ "ping": true }))
    }

    fn decode(_value: Value) -> Result<BoundedEcho, WireError> {
        Ok(BoundedEcho)
    }
}

struct OversizedResponseTransport {
    payload: Value,
}

impl HandoffTransport for OversizedResponseTransport {
    async fn invoke(
        &self,
        invocation: HandoffInvocation,
    ) -> Result<HandoffOutcome, HandoffTransportError> {
        let mut wire = serde_json::to_value(invocation).map_err(|_| TransportFault)?;
        let Some(object) = wire.as_object_mut() else {
            return Err(TransportFault.into());
        };
        object.remove("input");
        object.insert("certainty".to_owned(), json!("completed"));
        object.insert(
            "result".to_owned(),
            json!({ "kind": "returned", "value": self.payload.clone() }),
        );
        Ok(serde_json::from_value(wire).map_err(|_| TransportFault)?)
    }
}

#[test]
fn checked_handoff_and_remote_caller_enforce_bounds_before_dispatch_and_decode()
-> Result<(), Box<dyn Error>> {
    let interaction = compile_interaction::<BoundedEcho>()?;
    let projection = project([select("echo", &interaction, ProjectionModes::Direct)?])?;
    let installation = install(
        InstallationId::new("installation:bounds:v1")?,
        [direct_realization(
            &interaction,
            RealizationId::new("realization:bounds:v1")?,
            BoundedEchoHandler,
        )],
    )?;
    let binding = match bind(&projection, &installation.installation, CountingAdmission) {
        BindResult::Bound(binding) => binding,
        BindResult::Unrealized(_) => return Err("fixture did not bind".into()),
    };

    let context = CountingContext::default();
    let strict_limits = HandoffLimits::new(1024, 3, 4, 8, 16)?;
    let bounded_server = checked_handoff_with_limits(&binding.binding, strict_limits);
    assert_eq!(bounded_server.limits(), strict_limits);
    assert_eq!(
        checked_handoff(&binding.binding).limits(),
        HandoffLimits::DEFAULT
    );

    // 1. Deep input rejected BEFORE admission or handler execution.
    let deep_invocation = HandoffInvocation::new(
        binding.binding.manifest(),
        interaction.interaction_id(),
        InteractionMode::Direct,
        build_nested_object_value(5),
    )?;
    let err = block_on(bounded_server.invoke(deep_invocation, &context))
        .err()
        .ok_or("deep invocation must be rejected")?;
    assert_eq!(err.code(), HandoffDiagnosticCode::PayloadTooDeep);
    assert_eq!(context.admissions.load(Ordering::SeqCst), 0);
    assert_eq!(context.executions.load(Ordering::SeqCst), 0);

    // 2. Oversized raw wire bytes rejected via invoke_wire_bytes before parsing/dispatch.
    let valid_invocation = HandoffInvocation::new(
        binding.binding.manifest(),
        interaction.interaction_id(),
        InteractionMode::Direct,
        json!({ "ok": true }),
    )?;
    let wire_bytes = serde_json::to_vec(&valid_invocation)?;
    let tiny_wire_limits = HandoffLimits::new(16, 8, 16, 128, 64)?;
    let err = block_on(bounded_server.invoke_wire_bytes_with_limits(
        &wire_bytes,
        &context,
        tiny_wire_limits,
    ))
    .err()
    .ok_or("oversized wire invocation must be rejected")?;
    assert_eq!(err.code(), HandoffDiagnosticCode::PayloadTooLarge);
    assert_eq!(context.admissions.load(Ordering::SeqCst), 0);

    // 3. Valid wire bytes accepted via invoke_wire_bytes and HandoffOutcome::from_wire_bytes.
    let default_server = checked_handoff(&binding.binding);
    let outcome = block_on(default_server.invoke_wire_bytes(&wire_bytes, &context))?;
    assert_eq!(outcome.certainty(), InvocationCertainty::Completed);
    assert_eq!(context.admissions.load(Ordering::SeqCst), 1);
    assert_eq!(context.executions.load(Ordering::SeqCst), 1);

    let outcome_bytes = serde_json::to_vec(&outcome)?;
    let roundtrip = HandoffOutcome::from_wire_bytes(&outcome_bytes)?;
    assert_eq!(roundtrip, outcome);
    let outcome_too_large =
        HandoffOutcome::from_wire_bytes_with_limits(&outcome_bytes, tiny_wire_limits)
            .err()
            .ok_or("oversized outcome wire bytes must be rejected")?;
    assert_eq!(
        outcome_too_large.code(),
        HandoffDiagnosticCode::PayloadTooLarge
    );

    // 4. RemoteCaller rejects hostile oversized remote response before decoding.
    let binding_open = match bind(&projection, &installation.installation, admit_all()) {
        BindResult::Bound(binding) => binding,
        BindResult::Unrealized(_) => return Err("fixture did not bind".into()),
    };
    let handle = projection.handles().get("echo", &interaction)?;
    let caller = RemoteCaller::new_with_limits(
        binding_open.binding.manifest().clone(),
        OversizedResponseTransport {
            payload: json!({ "s": "0123456789abcdef" }),
        },
        HandoffLimits::new(1024, 8, 16, 8, 64)?,
    );
    let err = block_on(caller.call(&handle, BoundedEcho))
        .err()
        .ok_or("hostile oversized remote outcome must be rejected")?;
    assert!(matches!(err, RemoteCallError::InvalidOutcome));
    assert_eq!(err.certainty(), InvocationCertainty::Unknown);

    Ok(())
}

//! Wave 1C-i cross-language conformance tests covering:
//! - `tests/conformance/v1/contract-compatibility.json`
//! - `tests/conformance/v1/scoped-footprints.json`
//! - `tests/conformance/v1/authority-diff.json`
//! - `tests/conformance/v1/schema-path-sanitization.json`
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;

use boundary_core::{
    Compatibility, Interaction, InteractionContract, NoError, PortableSchema, ProgramErrorCode,
    ReadFootprint, ReadOnly, StaticInteractionId, WireCodec, WireError, contract_compatibility,
    footprint_subsumes, interaction_id, lifecycle::compile_interaction,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

fn overlay_contract(defaults: &Value, partial: &Value) -> InteractionContract {
    let mut merged: Map<String, Value> = defaults.as_object().expect("defaults object").clone();
    if let Some(fields) = partial.as_object() {
        for (key, value) in fields {
            merged.insert(key.clone(), value.clone());
        }
    }
    serde_json::from_value(Value::Object(merged)).expect("valid overlaid contract")
}

#[derive(Deserialize)]
struct CompatibilityVectors {
    version: u8,
    defaults: Value,
    cases: Vec<CompatibilityCase>,
}

#[derive(Deserialize)]
struct CompatibilityCase {
    name: String,
    compatible: bool,
    expected: Value,
    offered: Value,
}

#[test]
fn v1_contract_compatibility_conformance_including_closed_outputs() {
    let vectors: CompatibilityVectors = serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/contract-compatibility.json"
    ))
    .expect("valid contract-compatibility vectors");
    assert_eq!(vectors.version, 1);
    assert!(!vectors.cases.is_empty());

    for case in &vectors.cases {
        let expected = overlay_contract(&vectors.defaults, &case.expected);
        let offered = overlay_contract(&vectors.defaults, &case.offered);
        let result = contract_compatibility(&expected, &offered);
        assert_eq!(
            result.is_compatible(),
            case.compatible,
            "{}: {result:?}",
            case.name
        );
        if case.compatible {
            assert_eq!(result, Compatibility::Compatible, "{}", case.name);
        }
    }

    // Closed output objects reject both required and optional extra properties,
    // as well as opening `additionalProperties: true`.
    let closed_expected = overlay_contract(
        &vectors.defaults,
        &json!({
            "outputSchema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"],
                "additionalProperties": false
            }
        }),
    );
    let added_required = overlay_contract(
        &vectors.defaults,
        &json!({
            "outputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "secret": { "type": "string" }
                },
                "required": ["id", "secret"],
                "additionalProperties": false
            }
        }),
    );
    let opened_additional = overlay_contract(
        &vectors.defaults,
        &json!({
            "outputSchema": {
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"],
                "additionalProperties": true
            }
        }),
    );
    assert!(!contract_compatibility(&closed_expected, &added_required).is_compatible());
    assert!(!contract_compatibility(&closed_expected, &opened_additional).is_compatible());
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopedFootprintVectors {
    version: u8,
    valid: Vec<String>,
    invalid: Vec<String>,
    subsumption: Vec<SubsumptionCase>,
    resolution: Vec<ResolutionCase>,
    resolution_errors: Vec<ResolutionErrorCase>,
    compile_placeholder_checks: Vec<CompilePlaceholderCase>,
}

#[derive(Deserialize)]
struct SubsumptionCase {
    expected: String,
    offered: String,
    subsumes: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolutionCase {
    templates: Vec<String>,
    input: Value,
    expected_resolved: Vec<String>,
}

#[derive(Deserialize)]
struct ResolutionErrorCase {
    name: String,
    templates: Vec<String>,
    input: Value,
    code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompilePlaceholderCase {
    name: String,
    templates: Vec<String>,
    input_schema: Value,
    valid: bool,
    code: Option<String>,
}

#[test]
fn v1_scoped_footprints_conformance_fail_closed_and_placeholder_checks() {
    let vectors: ScopedFootprintVectors = serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/scoped-footprints.json"
    ))
    .expect("valid scoped-footprints vectors");
    assert_eq!(vectors.version, 1);

    for footprint in &vectors.valid {
        assert!(
            InteractionContract::builder(
                "check.valid",
                PortableSchema::any(),
                PortableSchema::any()
            )
            .reads([footprint.clone()])
            .finish()
            .is_ok(),
            "valid footprint: {footprint}"
        );
    }
    for footprint in &vectors.invalid {
        assert!(
            InteractionContract::builder(
                "check.invalid",
                PortableSchema::any(),
                PortableSchema::any()
            )
            .reads([footprint.clone()])
            .finish()
            .is_err(),
            "invalid footprint: {footprint}"
        );
    }
    for case in &vectors.subsumption {
        assert_eq!(
            footprint_subsumes(&case.expected, &case.offered),
            case.subsumes,
            "{} subsumes {}",
            case.expected,
            case.offered
        );
    }
    for case in &vectors.resolution {
        let resolved = InteractionContract::try_resolve_footprints(&case.templates, &case.input)
            .expect("resolution succeeds");
        assert_eq!(resolved, case.expected_resolved, "{:?}", case.templates);
    }
    for case in &vectors.resolution_errors {
        let err = InteractionContract::try_resolve_footprints(&case.templates, &case.input)
            .expect_err(&case.name);
        assert_eq!(case.code, "UNRESOLVED_FOOTPRINT_PLACEHOLDER");
        assert_eq!(
            err.code(),
            ProgramErrorCode::UnresolvedFootprintPlaceholder,
            "{}: {err:?}",
            case.name
        );
    }
    for case in &vectors.compile_placeholder_checks {
        let schema =
            PortableSchema::from_value(case.input_schema.clone()).expect("valid inputSchema");
        let check =
            InteractionContract::validate_templates_against_schema(&case.templates, &schema);
        if case.valid {
            assert!(check.is_ok(), "{}: {check:?}", case.name);
        } else {
            let err = check.expect_err(&case.name);
            assert_eq!(
                case.code.as_deref(),
                Some("INVALID_FOOTPRINT_PLACEHOLDER_SCHEMA")
            );
            assert_eq!(
                err.code(),
                ProgramErrorCode::InvalidFootprintPlaceholderSchema,
                "{}: {err:?}",
                case.name
            );
        }
    }
}

struct BadPlaceholderRead;
struct OptionalIdCodec;

impl WireCodec<BadPlaceholderRead> for OptionalIdCodec {
    fn schema() -> Result<PortableSchema, WireError> {
        PortableSchema::from_value(json!({
            "type": "object",
            "properties": { "id": { "type": "string" } },
            "additionalProperties": false
        }))
        .map_err(|error| WireError::Schema(error.to_string()))
    }

    fn encode(_value: &BadPlaceholderRead) -> Result<Value, WireError> {
        Ok(json!({}))
    }

    fn decode(_value: Value) -> Result<BadPlaceholderRead, WireError> {
        Ok(BadPlaceholderRead)
    }
}

impl Interaction for BadPlaceholderRead {
    const ID: StaticInteractionId = interaction_id!("docs.bad_placeholder");
    type Effect = ReadOnly;
    type Output = BadPlaceholderRead;
    type Error = NoError;
    type InputCodec = OptionalIdCodec;
    type OutputCodec = OptionalIdCodec;
    type ErrorCodec = NoError;

    fn footprint() -> ReadFootprint {
        ReadFootprint::new(&["document:{input.id}"])
    }
}

#[test]
fn compile_interaction_rejects_optional_footprint_placeholder() {
    let err = compile_interaction::<BadPlaceholderRead>().expect_err("must fail closed at compile");
    assert_eq!(
        err.code(),
        ProgramErrorCode::InvalidFootprintPlaceholderSchema
    );
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorityDiffVectors {
    version: u8,
    defaults: Value,
    contract_cases: Vec<AuthorityContractCase>,
    projection_cases: Vec<AuthorityProjectionCase>,
}

#[derive(Deserialize)]
struct AuthorityContractCase {
    name: String,
    before: Value,
    after: Value,
    expected: ExpectedAuthorityDiff,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorityProjectionCase {
    name: String,
    before_modes: Vec<String>,
    after_modes: Vec<String>,
    expected: ExpectedAuthorityDiff,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedAuthorityDiff {
    verdict: String,
    caller_breaking: bool,
    #[serde(default)]
    dimensions: Option<BTreeMap<String, String>>,
    #[serde(default)]
    indeterminate_reasons: Option<Vec<String>>,
}

#[test]
fn v1_authority_diff_conformance_vectors() {
    let vectors: AuthorityDiffVectors = serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/authority-diff.json"
    ))
    .expect("valid authority-diff vectors");
    assert_eq!(vectors.version, 1);

    for case in &vectors.contract_cases {
        let before = overlay_contract(&vectors.defaults, &case.before);
        let after = overlay_contract(&vectors.defaults, &case.after);
        let diff = before.classify_diff(&after);
        let wire = serde_json::to_value(&diff).expect("serialize contract authority diff");

        assert!(
            wire.get("requiresHumanReview").is_none()
                && wire.get("requires_human_review").is_none(),
            "{}: must not emit approval policy flags",
            case.name
        );
        assert_eq!(
            diff.verdict.as_str(),
            case.expected.verdict,
            "{}: diff={diff:?}",
            case.name
        );
        assert_eq!(
            diff.caller_breaking, case.expected.caller_breaking,
            "{}: diff={diff:?}",
            case.name
        );
        assert_eq!(
            diff.caller_breaking,
            !contract_compatibility(&before, &after).is_compatible(),
            "{}: caller_breaking must align with contract_compatibility",
            case.name
        );

        if let Some(expected_dims) = &case.expected.dimensions {
            let actual_dims = wire["dimensions"].as_object().expect("dimensions object");
            for (dim, expected_verdict) in expected_dims {
                assert_eq!(
                    actual_dims.get(dim).and_then(Value::as_str),
                    Some(expected_verdict.as_str()),
                    "{}: dimension `{dim}` mismatch in {wire}",
                    case.name
                );
            }
        }
        if let Some(expected_reasons) = &case.expected.indeterminate_reasons {
            let actual_reasons: Vec<&str> = diff
                .indeterminate_reasons
                .iter()
                .map(|r| r.as_str())
                .collect();
            let expected_refs: Vec<&str> = expected_reasons.iter().map(String::as_str).collect();
            assert_eq!(
                actual_reasons, expected_refs,
                "{}: indeterminate_reasons mismatch",
                case.name
            );
        }
    }

    for case in &vectors.projection_cases {
        let before_refs: Vec<&str> = case.before_modes.iter().map(String::as_str).collect();
        let after_refs: Vec<&str> = case.after_modes.iter().map(String::as_str).collect();
        let diff = InteractionContract::classify_projection_mode_names(&before_refs, &after_refs)
            .expect("valid mode names");
        let wire = serde_json::to_value(&diff).expect("serialize projection authority diff");

        assert!(
            wire.get("requiresHumanReview").is_none()
                && wire.get("requires_human_review").is_none(),
            "{}: must not emit approval policy flags",
            case.name
        );
        assert_eq!(
            diff.verdict.as_str(),
            case.expected.verdict,
            "{}: diff={diff:?}",
            case.name
        );
        assert_eq!(
            diff.caller_breaking, case.expected.caller_breaking,
            "{}: diff={diff:?}",
            case.name
        );
    }
}

#[test]
fn authority_diff_reports_not_schema_and_combinator_changes() {
    let base = json!({
        "version": 1,
        "id": "items.check",
        "inputSchema": {
            "type": "object",
            "properties": {
                "code": { "type": "string", "not": { "const": "bad" } },
                "val": { "oneOf": [{ "type": "string" }, { "type": "integer" }] }
            },
            "required": ["code", "val"],
            "additionalProperties": false
        },
        "outputSchema": { "type": "object", "additionalProperties": false },
        "reads": [],
        "changes": []
    });
    let changed = json!({
        "version": 1,
        "id": "items.check",
        "inputSchema": {
            "type": "object",
            "properties": {
                "code": { "type": "string", "not": { "const": "evil" } },
                "val": { "anyOf": [{ "type": "string" }, { "type": "boolean" }] }
            },
            "required": ["code", "val"],
            "additionalProperties": false
        },
        "outputSchema": { "type": "object", "additionalProperties": false },
        "reads": [],
        "changes": []
    });
    let before: InteractionContract = serde_json::from_value(base).expect("before");
    let after: InteractionContract = serde_json::from_value(changed).expect("after");
    let diff = before.classify_diff(&after);
    assert_eq!(diff.verdict.as_str(), "indeterminate");
    assert!(diff.caller_breaking);
    let reasons: Vec<&str> = diff
        .indeterminate_reasons
        .iter()
        .map(|r| r.as_str())
        .collect();
    assert!(reasons.contains(&"not-schema-changed"), "{reasons:?}");
    assert!(reasons.contains(&"combinator-changed"), "{reasons:?}");
}

#[derive(Deserialize)]
struct SchemaPathVectors {
    version: u8,
    cases: Vec<SchemaPathCase>,
}

#[derive(Deserialize)]
struct SchemaPathCase {
    name: String,
    schema: Value,
    input: Value,
    expected: ExpectedSanitizedViolation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedSanitizedViolation {
    schema_path: String,
    rule: String,
}

#[test]
fn v1_schema_path_sanitization_conformance_vectors() {
    let vectors: SchemaPathVectors = serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/schema-path-sanitization.json"
    ))
    .expect("valid schema-path-sanitization vectors");
    assert_eq!(vectors.version, 1);

    for case in &vectors.cases {
        let schema = PortableSchema::from_value(case.schema.clone()).expect("valid schema");
        assert!(
            !schema.accepts(&case.input),
            "{}: input must fail validation",
            case.name
        );
        let violation = schema
            .project_validation_failure(&case.input)
            .expect("projected violation");
        assert_eq!(
            violation.schema_path(),
            case.expected.schema_path,
            "{}: violation={violation:?}",
            case.name
        );
        assert_eq!(
            violation.rule().as_str(),
            case.expected.rule,
            "{}: violation={violation:?}",
            case.name
        );
        assert!(
            !violation.schema_path().contains("SECRET_"),
            "{}: secret key leaked in {}",
            case.name,
            violation.schema_path()
        );
    }

    // Valid values yield None; propertyNames failures redact the key.
    let record_schema = PortableSchema::from_value(json!({
        "type": "object",
        "propertyNames": { "type": "string", "pattern": "^[a-z]+$" },
        "additionalProperties": { "type": "string" }
    }))
    .expect("valid record schema");
    assert!(
        record_schema
            .project_validation_failure(&json!({ "ok": "yes" }))
            .is_none()
    );
    let key_err = record_schema
        .project_validation_failure(&json!({ "SECRET_UPPER_KEY": "yes" }))
        .expect("propertyNames failure");
    assert_eq!(key_err.schema_path(), "$.<additional>");
    assert_eq!(key_err.rule().as_str(), "propertyNames");
}

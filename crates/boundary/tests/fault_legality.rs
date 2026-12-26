//! Exercise the actual Handoff outcome decoder for every v1 fault combination.
use boundary::handoff::HandoffOutcome;
use serde_json::{Value, json};
use std::{collections::BTreeSet, error::Error};

#[test]
fn complete_fault_matrix() -> Result<(), Box<dyn Error>> {
    let evidence: Value = serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/fault-legality.json"
    ))?;
    assert_eq!(evidence["version"], 1);
    let cases = evidence["cases"].as_array().ok_or("missing cases")?;
    assert_eq!(cases.len(), 10);
    let mut seen = BTreeSet::new();
    for row in cases {
        let cause = row["cause"].as_str().ok_or("missing cause")?;
        assert!(seen.insert(cause));
        for mode in ["direct", "request"] {
            let mut legal = Vec::new();
            for certainty in ["not-started", "not-completed", "completed", "unknown"] {
                let wire = json!({
                    "version": 1,
                    "bindingDigest": format!("sha256:{}", "1".repeat(64)),
                    "installationId": "installation:wire:v1",
                    "interactionId": "tests.handoff.echo",
                    "expectedContractDigest": format!("sha256:{}", "2".repeat(64)),
                    "actualContractDigest": format!("sha256:{}", "3".repeat(64)),
                    "mode": mode,
                    "realizationId": "realization:wire:v1",
                    "certainty": certainty,
                    "result": { "kind": "fault", "cause": cause }
                });
                if serde_json::from_value::<HandoffOutcome>(wire).is_ok() {
                    legal.push(certainty);
                }
            }
            assert_eq!(json!(legal), row[mode], "{mode} {cause}");
        }
    }
    Ok(())
}

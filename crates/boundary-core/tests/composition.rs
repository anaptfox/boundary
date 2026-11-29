#![allow(unknown_lints, clippy::unused_async_trait_impl)]
//! Shared composition evidence is consumed without another implementation's runtime.
use boundary_core::{
    ChangeFootprint, ChangesState, Handler, Interaction, NoError, PortableSchema,
    StaticInteractionId, WireCodec, WireError,
    handoff::{HandoffInvocation, checked_handoff},
    interaction_id,
    lifecycle::{
        BindResult, InstallationId, InteractionMode, InteractionPresentationOverride,
        InvocationObservation, ProjectionModes, RealizationId, RequestCapability,
        RequestCapabilityFault, RequestControlDigest, RequestIdentity, admit_all, bind,
        compile_interaction, direct_realization, identified_request_realization, install,
        present_projection, project, select,
    },
};
use futures::executor::block_on;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    error::Error,
    sync::{Arc, Mutex},
};

#[test]
fn observation_validates_certainty_and_rejects_payloads() -> Result<(), Box<dyn Error>> {
    let vector: Value = serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/composition.json"
    ))?;
    let value = vector["observation"].clone();
    let observed: InvocationObservation = serde_json::from_value(value.clone())?;
    assert_eq!(serde_json::to_value(observed)?, value);

    let scoped_value = vector["scopedObservation"].clone();
    let scoped: InvocationObservation = serde_json::from_value(scoped_value.clone())?;
    assert_eq!(serde_json::to_value(scoped)?, scoped_value);

    let mut invalid = value.clone();
    invalid["certainty"] = json!("completed");
    assert!(serde_json::from_value::<InvocationObservation>(invalid).is_err());
    let mut invalid = value;
    invalid["input"] = json!({"secret":"must not leak"});
    assert!(serde_json::from_value::<InvocationObservation>(invalid).is_err());

    for bad_scoped in [json!([""]), json!([123]), json!("specs:1")] {
        let mut invalid = scoped_value.clone();
        invalid["scopedChanges"] = bad_scoped.clone();
        assert!(serde_json::from_value::<InvocationObservation>(invalid).is_err());
        let mut invalid = scoped_value.clone();
        invalid["scopedReads"] = bad_scoped;
        assert!(serde_json::from_value::<InvocationObservation>(invalid).is_err());
    }
    Ok(())
}

#[derive(Clone, Debug)]
struct SyncSpec {
    spec_id: String,
    org_id: String,
}

struct SyncSpecCodec;

impl WireCodec<SyncSpec> for SyncSpecCodec {
    fn schema() -> Result<PortableSchema, WireError> {
        PortableSchema::from_value(json!({
            "type": "object",
            "properties": {
                "specId": { "type": "string" },
                "orgId": { "type": "string" }
            },
            "required": ["specId", "orgId"],
            "additionalProperties": false
        }))
        .map_err(|error| WireError::Schema(error.to_string()))
    }

    fn encode(value: &SyncSpec) -> Result<Value, WireError> {
        Ok(json!({ "specId": value.spec_id, "orgId": value.org_id }))
    }

    fn decode(value: Value) -> Result<SyncSpec, WireError> {
        let Value::Object(mut obj) = value else {
            return Err(WireError::Decode("expected object".to_owned()));
        };
        let Some(Value::String(spec_id)) = obj.remove("specId") else {
            return Err(WireError::Decode("missing specId".to_owned()));
        };
        let Some(Value::String(org_id)) = obj.remove("orgId") else {
            return Err(WireError::Decode("missing orgId".to_owned()));
        };
        if !obj.is_empty() {
            return Err(WireError::Decode("unexpected fields".to_owned()));
        }
        Ok(SyncSpec { spec_id, org_id })
    }
}

struct StringCodec;

impl WireCodec<String> for StringCodec {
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

impl Interaction for SyncSpec {
    const ID: StaticInteractionId = interaction_id!("specs.sync");
    type Effect = ChangesState;
    type Output = String;
    type Error = NoError;
    type InputCodec = SyncSpecCodec;
    type OutputCodec = StringCodec;
    type ErrorCodec = NoError;

    fn footprint() -> ChangeFootprint {
        ChangeFootprint::new(
            &["specs:{input.specId}"],
            &["specs:{input.specId}", "specs:org:{input.orgId}"],
        )
    }
}

struct SyncHandler;

impl Handler<SyncSpec, ()> for SyncHandler {
    async fn handle(&self, _context: &(), input: SyncSpec) -> Result<String, NoError> {
        Ok(format!("{}:{}", input.org_id, input.spec_id))
    }
}

struct SyncRequest;

impl RequestCapability<SyncSpec, ()> for SyncRequest {
    async fn request<'a>(
        &'a self,
        _context: &'a (),
        input: SyncSpec,
    ) -> Result<Value, RequestCapabilityFault> {
        Ok(json!({ "proposedSpecId": input.spec_id }))
    }
}

type SyncSpecBinding = (
    boundary_core::lifecycle::Bound<(), boundary_core::lifecycle::AdmitAll>,
    boundary_core::lifecycle::ProjectionHandle<SyncSpec>,
);

fn bind_sync_spec() -> Result<SyncSpecBinding, Box<dyn Error>> {
    let compiled = compile_interaction::<SyncSpec>()?;
    let projection = project([select(
        "sync",
        &compiled,
        ProjectionModes::DirectAndRequest,
    )?])?;
    let handle = projection.handles().get::<SyncSpec>("sync", &compiled)?;
    let control_digest = RequestControlDigest::parse(format!("sha256:{}", "1".repeat(64)))?;
    let installed = install(
        InstallationId::new("specs:pg18:1")?,
        [
            direct_realization(&compiled, RealizationId::new("sync:v1")?, SyncHandler),
            identified_request_realization(
                &compiled,
                RealizationId::new("sync:req:v1")?,
                RequestIdentity::new(control_digest, PortableSchema::any()),
                SyncRequest,
            ),
        ],
    )?;
    let BindResult::Bound(bound) = bind(&projection, &installed.installation, admit_all()) else {
        return Err("expected bound".into());
    };
    Ok((*bound, handle))
}

#[test]
fn native_caller_emits_scoped_observations() -> Result<(), Box<dyn Error>> {
    block_on(async {
        let (bound, handle) = bind_sync_spec()?;
        let native_seen = Arc::new(Mutex::new(Vec::<InvocationObservation>::new()));
        let sink = Arc::clone(&native_seen);
        let out = bound
            .binding
            .caller()
            .call_observed(
                &(),
                &handle,
                SyncSpec {
                    spec_id: "spec-1".to_owned(),
                    org_id: "org-1".to_owned(),
                },
                Some(json!({ "tx": 42 })),
                move |obs| {
                    let sink = Arc::clone(&sink);
                    async move {
                        if let Ok(mut guard) = sink.lock() {
                            guard.push(obs);
                        }
                        Err::<(), _>("delivery failed")
                    }
                },
            )
            .await?;
        assert_eq!(out, "org-1:spec-1");
        let obs = native_seen
            .lock()
            .map_err(|_| "lock poisoned")?
            .pop()
            .ok_or("missing native observation")?;
        assert_eq!(obs.as_value()["certainty"], json!("completed"));
        assert_eq!(obs.as_value()["resultKind"], json!("returned"));
        assert_eq!(obs.as_value()["scopedReads"], json!(["specs:spec-1"]));
        assert_eq!(
            obs.as_value()["scopedChanges"],
            json!(["specs:org:org-1", "specs:spec-1"])
        );
        assert_eq!(obs.as_value()["correlation"], json!({ "tx": 42 }));

        let req_seen = Arc::new(Mutex::new(Vec::<InvocationObservation>::new()));
        let sink = Arc::clone(&req_seen);
        let proposal = bound
            .binding
            .caller()
            .request_observed(
                &(),
                &handle,
                SyncSpec {
                    spec_id: "spec-2".to_owned(),
                    org_id: "org-2".to_owned(),
                },
                None,
                move |obs| {
                    let sink = Arc::clone(&sink);
                    async move {
                        if let Ok(mut guard) = sink.lock() {
                            guard.push(obs);
                        }
                        Ok::<(), ()>(())
                    }
                },
            )
            .await?;
        assert_eq!(proposal["proposedSpecId"], json!("spec-2"));
        let req_obs = req_seen
            .lock()
            .map_err(|_| "lock poisoned")?
            .pop()
            .ok_or("missing request observation")?;
        assert_eq!(req_obs.as_value()["mode"], json!("request"));
        assert_eq!(req_obs.as_value()["certainty"], json!("not-started"));
        assert_eq!(req_obs.as_value()["resultKind"], json!("proposed"));
        assert_eq!(
            req_obs.as_value()["scopedChanges"],
            json!(["specs:org:org-2", "specs:spec-2"])
        );
        Ok(())
    })
}

#[test]
fn handoff_emits_scoped_observations_only_for_valid_input() -> Result<(), Box<dyn Error>> {
    block_on(async {
        let (bound, handle) = bind_sync_spec()?;
        let handoff = checked_handoff(&bound.binding);
        let interaction_id = handle.interaction_id();
        let valid_inv = HandoffInvocation::new(
            handoff.manifest(),
            interaction_id,
            InteractionMode::Direct,
            json!({ "specId": "spec-9", "orgId": "org-9" }),
        )?;
        let handoff_seen = Arc::new(Mutex::new(Vec::<InvocationObservation>::new()));
        let sink = Arc::clone(&handoff_seen);
        let _ = handoff
            .invoke_observed(valid_inv, &(), None, move |obs| {
                let sink = Arc::clone(&sink);
                async move {
                    if let Ok(mut guard) = sink.lock() {
                        guard.push(obs);
                    }
                    Ok::<(), ()>(())
                }
            })
            .await?;
        let invalid_inv = HandoffInvocation::new(
            handoff.manifest(),
            interaction_id,
            InteractionMode::Direct,
            json!({ "bad": true }),
        )?;
        let sink = Arc::clone(&handoff_seen);
        let _ = handoff
            .invoke_observed(invalid_inv, &(), None, move |obs| {
                let sink = Arc::clone(&sink);
                async move {
                    if let Ok(mut guard) = sink.lock() {
                        guard.push(obs);
                    }
                    Ok::<(), ()>(())
                }
            })
            .await?;
        let guard = handoff_seen.lock().map_err(|_| "lock poisoned")?;
        assert_eq!(guard.len(), 2);
        assert_eq!(
            guard[0].as_value()["scopedChanges"],
            json!(["specs:org:org-9", "specs:spec-9"])
        );
        assert!(guard[1].as_value().get("scopedChanges").is_none());
        assert!(guard[1].as_value().get("scopedReads").is_none());
        Ok(())
    })
}

#[test]
fn empty_presentation_is_stable_and_rejects_unselected_prose() -> Result<(), Box<dyn Error>> {
    let projection = project(Vec::new())?;
    let first = present_projection(&projection, &BTreeMap::new())?;
    assert_eq!(first.as_value()["interactions"], json!([]));
    assert_eq!(
        first.as_value()["projectionDigest"],
        json!(projection.manifest().projection_digest())
    );
    let mut overrides = BTreeMap::new();
    overrides.insert(
        "unselected".to_owned(),
        InteractionPresentationOverride::default(),
    );
    assert!(present_projection(&projection, &overrides).is_err());
    Ok(())
}

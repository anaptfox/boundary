use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};
use thiserror::Error;

use super::{
    BindingDigest, BindingManifest, BoundInteraction, InstallationDigest, InstallationId,
    InvocationCertainty, InvocationResultKind, ProjectionDigest, RealizationId,
};
use crate::{
    ContractDigest, InteractionId, canonical_json, program::try_resolve_footprints,
};

/// Validated invocation evidence; neither authority nor a retry instruction.
/// Hosts choose a delivery channel and explicitly redact correlation data.
#[derive(Clone, Debug, Serialize)]
#[serde(transparent)]
pub struct InvocationObservation(Value);

/// Malformed observation fields or contradictory completion evidence.
#[derive(Debug, Error)]
#[error("invalid invocation observation: {0}")]
pub struct ObservationError(String);

impl ObservationError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl InvocationObservation {
    /// Validates a portable observation without authenticating its publisher.
    ///
    /// # Errors
    /// Returns an error for unknown fields, malformed identities or invalid outcomes.
    pub fn from_value(value: Value) -> Result<Self, ObservationError> {
        let invalid = || ObservationError("invalid fields or outcome".to_owned());
        canonical_json(&value).map_err(|error| ObservationError(error.to_string()))?;
        let object = value.as_object().ok_or_else(invalid)?;
        let required = [
            "version",
            "bindingDigest",
            "projectionDigest",
            "installationId",
            "installationDigest",
            "interactionId",
            "expectedContractDigest",
            "actualContractDigest",
            "mode",
            "realizationId",
            "certainty",
            "resultKind",
            "reads",
            "changes",
        ];
        let optional = ["correlation", "scopedReads", "scopedChanges"];
        if required.iter().any(|key| !object.contains_key(*key))
            || object
                .keys()
                .any(|key| !required.contains(&key.as_str()) && !optional.contains(&key.as_str()))
        {
            return Err(invalid());
        }
        let text = |key: &str| value[key].as_str().ok_or_else(invalid);
        BindingDigest::parse(text("bindingDigest")?).map_err(|_| invalid())?;
        ProjectionDigest::parse(text("projectionDigest")?).map_err(|_| invalid())?;
        InstallationDigest::parse(text("installationDigest")?).map_err(|_| invalid())?;
        ContractDigest::parse(text("expectedContractDigest")?).map_err(|_| invalid())?;
        ContractDigest::parse(text("actualContractDigest")?).map_err(|_| invalid())?;
        InstallationId::new(text("installationId")?).map_err(|_| invalid())?;
        RealizationId::new(text("realizationId")?).map_err(|_| invalid())?;
        InteractionId::parse(text("interactionId")?).map_err(|_| invalid())?;
        for key in ["reads", "changes"] {
            let resources = value[key].as_array().ok_or_else(invalid)?;
            if resources
                .iter()
                .any(|resource| resource.as_str().is_none_or(str::is_empty))
            {
                return Err(invalid());
            }
        }
        for key in ["scopedReads", "scopedChanges"] {
            if let Some(scoped) = object.get(key) {
                let resources = scoped.as_array().ok_or_else(invalid)?;
                if resources
                    .iter()
                    .any(|resource| resource.as_str().is_none_or(str::is_empty))
                {
                    return Err(invalid());
                }
            }
        }
        let mode = text("mode")?;
        let certainty = text("certainty")?;
        let legal = match text("resultKind")? {
            "fault" => ["not-started", "not-completed", "unknown"].contains(&certainty),
            "proposed" => mode == "request" && certainty == "not-started",
            "denied" => certainty == "not-started",
            "returned" | "declared-error" => mode == "direct" && certainty == "completed",
            _ => false,
        };
        if value["version"] != 1 || !["direct", "request"].contains(&mode) || !legal {
            return Err(invalid());
        }
        Ok(Self(value))
    }

    /// Returns immutable evidence with no input, output, or implicit context.
    #[must_use]
    pub const fn as_value(&self) -> &Value {
        &self.0
    }
}

impl<'de> Deserialize<'de> for InvocationObservation {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::from_value(Value::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

pub(crate) fn insert_scoped_footprints(
    event: &mut Map<String, Value>,
    reads: &[String],
    changes: &[String],
    input: Option<&Value>,
) {
    let Some(input) = input else {
        return;
    };
    if reads.iter().any(|value| value.contains('{')) {
        if let Ok(resolved) = try_resolve_footprints(reads, input) {
            event.insert("scopedReads".to_owned(), json!(resolved));
        }
    }
    if changes.iter().any(|value| value.contains('{')) {
        if let Ok(resolved) = try_resolve_footprints(changes, input) {
            event.insert("scopedChanges".to_owned(), json!(resolved));
        }
    }
}

pub(crate) fn build_observation(
    manifest: &BindingManifest,
    bound: &BoundInteraction,
    certainty: InvocationCertainty,
    result_kind: InvocationResultKind,
    input: Option<&Value>,
    correlation: Option<Value>,
) -> Result<InvocationObservation, ObservationError> {
    let descriptor = manifest
        .actual_program()
        .interaction(bound.interaction_id())
        .ok_or_else(|| {
            ObservationError::new("bound interaction is absent from the actual program")
        })?;
    let reads = descriptor.contract().reads();
    let changes = descriptor.contract().changes();
    let mut event = Map::new();
    event.insert("version".to_owned(), json!(1));
    event.insert("bindingDigest".to_owned(), json!(manifest.binding_digest()));
    event.insert(
        "projectionDigest".to_owned(),
        json!(manifest.projection_digest()),
    );
    event.insert(
        "installationId".to_owned(),
        json!(manifest.installation_id()),
    );
    event.insert(
        "installationDigest".to_owned(),
        json!(manifest.installation_digest()),
    );
    event.insert("interactionId".to_owned(), json!(bound.interaction_id()));
    event.insert(
        "expectedContractDigest".to_owned(),
        json!(bound.expected_contract_digest()),
    );
    event.insert(
        "actualContractDigest".to_owned(),
        json!(bound.actual_contract_digest()),
    );
    event.insert("mode".to_owned(), json!(bound.mode()));
    event.insert("realizationId".to_owned(), json!(bound.realization_id()));
    event.insert("certainty".to_owned(), json!(certainty));
    event.insert("resultKind".to_owned(), json!(result_kind));
    event.insert("reads".to_owned(), json!(reads));
    event.insert("changes".to_owned(), json!(changes));
    insert_scoped_footprints(&mut event, reads, changes, input);
    if let Some(correlation) = correlation {
        event.insert("correlation".to_owned(), correlation);
    }
    InvocationObservation::from_value(Value::Object(event))
}

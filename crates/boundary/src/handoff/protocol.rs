use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use super::bounds::{HandoffLimits, parse_bounded_json};
use crate::{ContractDigest, InteractionId};

use crate::lifecycle::{
    BindingDigest, BindingManifest, BoundInteraction, InstallationId, InteractionMode,
    InvocationCertainty, RealizationId,
};

mod request_meta;
mod types;
mod validation;

pub use request_meta::HandoffRequestMeta;
pub use types::{
    HandoffDiagnosticCode, HandoffError, HandoffFaultCause, HandoffResult, HandoffValidationIssue,
    http_status_for_rejection_code, is_conflict_rejection_code,
};
use validation::{
    bounds_failure, invalid_invocation, invalid_outcome, manifest_interaction, unsupported_version,
    validate_result,
};
pub(crate) use validation::{
    input_is_valid, validate_invocation_with_limits, validate_outcome,
    validate_outcome_with_limits, validate_response,
};

/// Exact, owned version 1 invocation envelope.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffInvocation {
    version: u8,
    binding_digest: BindingDigest,
    installation_id: InstallationId,
    interaction_id: InteractionId,
    expected_contract_digest: ContractDigest,
    actual_contract_digest: ContractDigest,
    mode: InteractionMode,
    realization_id: RealizationId,
    input: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_meta: Option<HandoffRequestMeta>,
}

impl HandoffInvocation {
    /// Creates an invocation from one exact Binding manifest entry.
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] unless the interaction and mode are exposed.
    pub fn new(
        manifest: &BindingManifest,
        interaction_id: &InteractionId,
        mode: InteractionMode,
        input: Value,
    ) -> Result<Self, HandoffError> {
        let interaction = manifest_interaction(manifest, interaction_id, mode)?;
        Ok(Self::from_interaction(manifest, interaction, input))
    }

    /// Creates a request-mode invocation carrying optional [`HandoffRequestMeta`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when `mode` is not [`InteractionMode::Request`],
    /// the interaction/mode is unexposed, or `request_meta` is invalid.
    pub fn new_with_request_meta(
        manifest: &BindingManifest,
        interaction_id: &InteractionId,
        mode: InteractionMode,
        input: Value,
        request_meta: HandoffRequestMeta,
    ) -> Result<Self, HandoffError> {
        if mode != InteractionMode::Request {
            return Err(invalid_invocation("invocation.requestMeta"));
        }
        request_meta.validate()?;
        let mut invocation = Self::new(manifest, interaction_id, mode, input)?;
        invocation.request_meta = Some(request_meta);
        Ok(invocation)
    }

    /// Parses an untrusted wire invocation from UTF-8 bytes under [`HandoffLimits::DEFAULT`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when structural bounds, JSON syntax, or envelope laws fail.
    pub fn from_wire_bytes(raw: &[u8]) -> Result<Self, HandoffError> {
        Self::from_wire_bytes_with_limits(raw, HandoffLimits::DEFAULT)
    }

    /// Parses an untrusted wire invocation from UTF-8 bytes under explicit [`HandoffLimits`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when structural bounds, JSON syntax, or envelope laws fail.
    pub fn from_wire_bytes_with_limits(
        raw: &[u8],
        limits: HandoffLimits,
    ) -> Result<Self, HandoffError> {
        let value =
            parse_bounded_json(raw, limits).map_err(|error| bounds_failure(error, "invocation"))?;
        if value.as_object().is_some_and(|obj| {
            obj.get("version")
                .is_some_and(|version| version.as_u64() != Some(1))
        }) {
            return Err(unsupported_version("invocation.version"));
        }
        serde_json::from_value(value).map_err(|_| invalid_invocation("invocation"))
    }

    /// Parses an untrusted wire invocation from a UTF-8 string under [`HandoffLimits::DEFAULT`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when structural bounds, JSON syntax, or envelope laws fail.
    pub fn from_wire_str(raw: &str) -> Result<Self, HandoffError> {
        Self::from_wire_bytes(raw.as_bytes())
    }

    /// Parses an untrusted wire invocation from a UTF-8 string under explicit [`HandoffLimits`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when structural bounds, JSON syntax, or envelope laws fail.
    pub fn from_wire_str_with_limits(
        raw: &str,
        limits: HandoffLimits,
    ) -> Result<Self, HandoffError> {
        Self::from_wire_bytes_with_limits(raw.as_bytes(), limits)
    }

    pub(super) fn from_interaction(
        manifest: &BindingManifest,
        interaction: &BoundInteraction,
        input: Value,
    ) -> Self {
        Self {
            version: 1,
            binding_digest: manifest.binding_digest().clone(),
            installation_id: manifest.installation_id().clone(),
            interaction_id: interaction.interaction_id().clone(),
            expected_contract_digest: interaction.expected_contract_digest().clone(),
            actual_contract_digest: interaction.actual_contract_digest().clone(),
            mode: interaction.mode(),
            realization_id: interaction.realization_id().clone(),
            input,
            request_meta: None,
        }
    }

    /// Returns portable input owned by this invocation.
    #[must_use]
    pub const fn input(&self) -> &Value {
        &self.input
    }

    /// Returns optional request-mode metadata (`requestMeta`), if attached.
    #[must_use]
    pub const fn request_meta(&self) -> Option<&HandoffRequestMeta> {
        self.request_meta.as_ref()
    }

    /// Returns the selected interaction identifier.
    #[must_use]
    pub const fn interaction_id(&self) -> &InteractionId {
        &self.interaction_id
    }

    /// Returns the selected mode.
    #[must_use]
    pub const fn mode(&self) -> InteractionMode {
        self.mode
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawInvocation {
    version: u8,
    binding_digest: BindingDigest,
    installation_id: InstallationId,
    interaction_id: InteractionId,
    expected_contract_digest: ContractDigest,
    actual_contract_digest: ContractDigest,
    mode: InteractionMode,
    realization_id: RealizationId,
    input: Value,
    #[serde(
        default,
        deserialize_with = "request_meta::deserialize_present_request_meta"
    )]
    request_meta: Option<HandoffRequestMeta>,
}

impl<'de> Deserialize<'de> for HandoffInvocation {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawInvocation::deserialize(deserializer)?;
        if raw.version != 1 {
            return Err(serde::de::Error::custom(
                "only Handoff protocol version 1 is accepted",
            ));
        }
        if raw.mode != InteractionMode::Request && raw.request_meta.is_some() {
            return Err(serde::de::Error::custom(
                "requestMeta is not permitted on direct invocations",
            ));
        }
        Ok(Self {
            version: raw.version,
            binding_digest: raw.binding_digest,
            installation_id: raw.installation_id,
            interaction_id: raw.interaction_id,
            expected_contract_digest: raw.expected_contract_digest,
            actual_contract_digest: raw.actual_contract_digest,
            mode: raw.mode,
            realization_id: raw.realization_id,
            input: raw.input,
            request_meta: raw.request_meta,
        })
    }
}

/// Exact, owned version 1 outcome envelope.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffOutcome {
    version: u8,
    binding_digest: BindingDigest,
    installation_id: InstallationId,
    interaction_id: InteractionId,
    expected_contract_digest: ContractDigest,
    actual_contract_digest: ContractDigest,
    mode: InteractionMode,
    realization_id: RealizationId,
    certainty: InvocationCertainty,
    result: HandoffResult,
}

impl HandoffOutcome {
    pub(crate) fn new(
        invocation: &HandoffInvocation,
        certainty: InvocationCertainty,
        result: HandoffResult,
    ) -> Result<Self, HandoffError> {
        validate_result(invocation.mode, certainty, &result)?;
        Ok(Self {
            version: 1,
            binding_digest: invocation.binding_digest.clone(),
            installation_id: invocation.installation_id.clone(),
            interaction_id: invocation.interaction_id.clone(),
            expected_contract_digest: invocation.expected_contract_digest.clone(),
            actual_contract_digest: invocation.actual_contract_digest.clone(),
            mode: invocation.mode,
            realization_id: invocation.realization_id.clone(),
            certainty,
            result,
        })
    }

    /// Parses an untrusted wire outcome from UTF-8 bytes under [`HandoffLimits::DEFAULT`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when structural bounds, JSON syntax, or envelope laws fail.
    pub fn from_wire_bytes(raw: &[u8]) -> Result<Self, HandoffError> {
        Self::from_wire_bytes_with_limits(raw, HandoffLimits::DEFAULT)
    }

    /// Parses an untrusted wire outcome from UTF-8 bytes under explicit [`HandoffLimits`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when structural bounds, JSON syntax, or envelope laws fail.
    pub fn from_wire_bytes_with_limits(
        raw: &[u8],
        limits: HandoffLimits,
    ) -> Result<Self, HandoffError> {
        let value =
            parse_bounded_json(raw, limits).map_err(|error| bounds_failure(error, "outcome"))?;
        if value.as_object().is_some_and(|obj| {
            obj.get("version")
                .is_some_and(|version| version.as_u64() != Some(1))
        }) {
            return Err(unsupported_version("outcome.version"));
        }
        serde_json::from_value(value).map_err(|_| invalid_outcome("outcome"))
    }

    /// Parses an untrusted wire outcome from a UTF-8 string under [`HandoffLimits::DEFAULT`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when structural bounds, JSON syntax, or envelope laws fail.
    pub fn from_wire_str(raw: &str) -> Result<Self, HandoffError> {
        Self::from_wire_bytes(raw.as_bytes())
    }

    /// Parses an untrusted wire outcome from a UTF-8 string under explicit [`HandoffLimits`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when structural bounds, JSON syntax, or envelope laws fail.
    pub fn from_wire_str_with_limits(
        raw: &str,
        limits: HandoffLimits,
    ) -> Result<Self, HandoffError> {
        Self::from_wire_bytes_with_limits(raw.as_bytes(), limits)
    }

    /// Returns the execution certainty carried by this outcome.
    #[must_use]
    pub const fn certainty(&self) -> InvocationCertainty {
        self.certainty
    }

    /// Returns the exhaustive portable result.
    #[must_use]
    pub const fn result(&self) -> &HandoffResult {
        &self.result
    }

    pub(crate) fn into_result(self) -> HandoffResult {
        self.result
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawOutcome {
    version: u8,
    binding_digest: BindingDigest,
    installation_id: InstallationId,
    interaction_id: InteractionId,
    expected_contract_digest: ContractDigest,
    actual_contract_digest: ContractDigest,
    mode: InteractionMode,
    realization_id: RealizationId,
    certainty: InvocationCertainty,
    result: HandoffResult,
}

impl<'de> Deserialize<'de> for HandoffOutcome {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawOutcome::deserialize(deserializer)?;
        if raw.version != 1 {
            return Err(serde::de::Error::custom(
                "only Handoff protocol version 1 is accepted",
            ));
        }
        validate_result(raw.mode, raw.certainty, &raw.result).map_err(serde::de::Error::custom)?;
        Ok(Self {
            version: raw.version,
            binding_digest: raw.binding_digest,
            installation_id: raw.installation_id,
            interaction_id: raw.interaction_id,
            expected_contract_digest: raw.expected_contract_digest,
            actual_contract_digest: raw.actual_contract_digest,
            mode: raw.mode,
            realization_id: raw.realization_id,
            certainty: raw.certainty,
            result: raw.result,
        })
    }
}

#![allow(clippy::missing_errors_doc)]

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Number, Value};

use super::ControlError;
use super::idempotency::{
    validate_preconditions, validate_request_idempotency_key, validate_revocation_key,
};
use crate::hash_json_digest;

/// Canonical hashing domain for version 1 Control proposal records.
pub const CONTROL_PROPOSAL_DOMAIN: &str = "boundary.control-proposal/v1";

/// Public subject descriptor inside a portable Control proposal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableControlSubject {
    /// Subject kind.
    pub kind: String,
    /// Subject identifier.
    pub id: String,
}

/// Public effect summary entry inside a portable Control proposal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableControlEffect {
    /// Effect kind.
    pub kind: String,
    /// Effect action verb.
    pub action: String,
    /// Target resource descriptor.
    pub resource: String,
    /// Optional human-readable description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Optional structured effect details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

fn deserialize_present_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    String::deserialize(deserializer).map(Some)
}

fn deserialize_present_non_null<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    if value.is_null() {
        return Err(serde::de::Error::custom("preconditions must not be null"));
    }
    Ok(Some(value))
}

/// Portable version 1 Control proposal payload prior to attaching `proposalDigest`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableProposalWithoutDigest {
    /// Record format version (must be 1).
    pub version: u8,
    /// Proposal identifier.
    pub id: String,
    /// Origin Binding digest.
    pub binding_digest: String,
    /// Selected Projection digest.
    pub projection_digest: String,
    /// Target Installation identifier.
    pub installation_id: String,
    /// Target Installation digest.
    pub installation_digest: String,
    /// Expected selected-subset Program digest.
    pub expected_program_digest: String,
    /// Actual selected-subset Program digest.
    pub actual_program_digest: String,
    /// Full Installation Program digest.
    pub program_digest: String,
    /// Static Control contract digest.
    pub control_digest: String,
    /// Target interaction identifier.
    pub interaction_id: String,
    /// Expected interaction contract digest.
    pub expected_contract_digest: String,
    /// Actual interaction contract digest.
    pub contract_digest: String,
    /// Request realization identifier.
    pub request_realization_id: String,
    /// Execution realization identifier.
    pub execution_realization_id: String,
    /// Packaged Control realization digest.
    pub control_realization_digest: String,
    /// Actor identity that created the request.
    pub requested_by: String,
    /// Private normalized interaction input.
    pub input: Value,
    /// Host-designated public subject.
    pub subject: PortableControlSubject,
    /// Private plan baseline snapshot.
    pub baseline: Value,
    /// Host-designated public baseline summary.
    pub baseline_summary: String,
    /// Public effect descriptions.
    pub effects: Vec<PortableControlEffect>,
    /// Private realization state.
    pub state: Value,
    /// Public preview payload.
    pub preview: Value,
    /// Creation timestamp.
    pub created_at: Number,
    /// Optional journal-private request-level idempotency key (`"idempotencyKey"` on the wire).
    #[serde(
        default,
        rename = "idempotencyKey",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_string"
    )]
    pub request_idempotency_key: Option<String>,
    /// Optional journal-private commit-time preconditions.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_non_null"
    )]
    pub preconditions: Option<Value>,
    /// Optional journal-private authority-root revocation key (`"revocationKey"` on the wire).
    #[serde(
        default,
        rename = "revocationKey",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_string"
    )]
    pub revocation_key: Option<String>,
}

impl PortableProposalWithoutDigest {
    /// Validates optional W4/W5/W6 fields on this proposal candidate.
    pub fn validate(&self) -> Result<(), ControlError> {
        if self.version != 1 {
            return Err(ControlError::InvalidValue("proposal version must be 1"));
        }
        if let Some(key) = &self.request_idempotency_key {
            validate_request_idempotency_key(key)?;
        }
        if let Some(preconditions) = &self.preconditions {
            validate_preconditions(preconditions)?;
        }
        if let Some(revocation_key) = &self.revocation_key {
            validate_revocation_key(revocation_key)?;
        }
        Ok(())
    }

    /// Computes the canonical `boundary.control-proposal/v1` SHA-256 digest.
    pub fn proposal_digest(&self) -> Result<String, ControlError> {
        self.validate()?;
        let value = serde_json::to_value(self)
            .map_err(|_| ControlError::InvalidValue("proposal could not serialize"))?;
        hash_json_digest(CONTROL_PROPOSAL_DOMAIN, &value)
            .map_err(|_| ControlError::InvalidValue("proposal is not portable JSON"))
    }
}

/// Complete durable version 1 Control proposal record with `proposalDigest`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableProposal {
    /// Record format version (must be 1).
    pub version: u8,
    /// Proposal identifier.
    pub id: String,
    /// Canonical `boundary.control-proposal/v1` SHA-256 digest.
    pub proposal_digest: String,
    /// Origin Binding digest.
    pub binding_digest: String,
    /// Selected Projection digest.
    pub projection_digest: String,
    /// Target Installation identifier.
    pub installation_id: String,
    /// Target Installation digest.
    pub installation_digest: String,
    /// Expected selected-subset Program digest.
    pub expected_program_digest: String,
    /// Actual selected-subset Program digest.
    pub actual_program_digest: String,
    /// Full Installation Program digest.
    pub program_digest: String,
    /// Static Control contract digest.
    pub control_digest: String,
    /// Target interaction identifier.
    pub interaction_id: String,
    /// Expected interaction contract digest.
    pub expected_contract_digest: String,
    /// Actual interaction contract digest.
    pub contract_digest: String,
    /// Request realization identifier.
    pub request_realization_id: String,
    /// Execution realization identifier.
    pub execution_realization_id: String,
    /// Packaged Control realization digest.
    pub control_realization_digest: String,
    /// Actor identity that created the request.
    pub requested_by: String,
    /// Private normalized interaction input.
    pub input: Value,
    /// Host-designated public subject.
    pub subject: PortableControlSubject,
    /// Private plan baseline snapshot.
    pub baseline: Value,
    /// Host-designated public baseline summary.
    pub baseline_summary: String,
    /// Public effect descriptions.
    pub effects: Vec<PortableControlEffect>,
    /// Private realization state.
    pub state: Value,
    /// Public preview payload.
    pub preview: Value,
    /// Creation timestamp.
    pub created_at: Number,
    /// Optional journal-private request-level idempotency key (`"idempotencyKey"` on the wire).
    #[serde(
        default,
        rename = "idempotencyKey",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_string"
    )]
    pub request_idempotency_key: Option<String>,
    /// Optional journal-private commit-time preconditions.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_non_null"
    )]
    pub preconditions: Option<Value>,
    /// Optional journal-private authority-root revocation key (`"revocationKey"` on the wire).
    #[serde(
        default,
        rename = "revocationKey",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_string"
    )]
    pub revocation_key: Option<String>,
}

/// Public proposal projection excluding all journal-private fields
/// (`input`, `baseline`, `state`, `preconditions`, `idempotencyKey`, `revocationKey`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublicProposal {
    /// Record format version (must be 1).
    pub version: u8,
    /// Proposal identifier.
    pub id: String,
    /// Canonical `boundary.control-proposal/v1` SHA-256 digest.
    pub proposal_digest: String,
    /// Origin Binding digest.
    pub binding_digest: String,
    /// Selected Projection digest.
    pub projection_digest: String,
    /// Target Installation identifier.
    pub installation_id: String,
    /// Target Installation digest.
    pub installation_digest: String,
    /// Expected selected-subset Program digest.
    pub expected_program_digest: String,
    /// Actual selected-subset Program digest.
    pub actual_program_digest: String,
    /// Full Installation Program digest.
    pub program_digest: String,
    /// Static Control contract digest.
    pub control_digest: String,
    /// Target interaction identifier.
    pub interaction_id: String,
    /// Expected interaction contract digest.
    pub expected_contract_digest: String,
    /// Actual interaction contract digest.
    pub contract_digest: String,
    /// Request realization identifier.
    pub request_realization_id: String,
    /// Execution realization identifier.
    pub execution_realization_id: String,
    /// Packaged Control realization digest.
    pub control_realization_digest: String,
    /// Actor identity that created the request.
    pub requested_by: String,
    /// Host-designated public subject.
    pub subject: PortableControlSubject,
    /// Host-designated public baseline summary.
    pub baseline_summary: String,
    /// Public effect descriptions.
    pub effects: Vec<PortableControlEffect>,
    /// Public preview payload.
    pub preview: Value,
    /// Creation timestamp.
    pub created_at: Number,
}

impl PortableProposal {
    /// Constructs a [`PortableProposal`] and pins its `proposal_digest`.
    pub fn from_without_digest(
        without: PortableProposalWithoutDigest,
    ) -> Result<Self, ControlError> {
        let proposal_digest = without.proposal_digest()?;
        Ok(Self {
            version: without.version,
            id: without.id,
            proposal_digest,
            binding_digest: without.binding_digest,
            projection_digest: without.projection_digest,
            installation_id: without.installation_id,
            installation_digest: without.installation_digest,
            expected_program_digest: without.expected_program_digest,
            actual_program_digest: without.actual_program_digest,
            program_digest: without.program_digest,
            control_digest: without.control_digest,
            interaction_id: without.interaction_id,
            expected_contract_digest: without.expected_contract_digest,
            contract_digest: without.contract_digest,
            request_realization_id: without.request_realization_id,
            execution_realization_id: without.execution_realization_id,
            control_realization_digest: without.control_realization_digest,
            requested_by: without.requested_by,
            input: without.input,
            subject: without.subject,
            baseline: without.baseline,
            baseline_summary: without.baseline_summary,
            effects: without.effects,
            state: without.state,
            preview: without.preview,
            created_at: without.created_at,
            request_idempotency_key: without.request_idempotency_key,
            preconditions: without.preconditions,
            revocation_key: without.revocation_key,
        })
    }

    /// Strips `proposal_digest` and returns the canonical preimage structure.
    #[must_use]
    pub fn without_digest(&self) -> PortableProposalWithoutDigest {
        PortableProposalWithoutDigest {
            version: self.version,
            id: self.id.clone(),
            binding_digest: self.binding_digest.clone(),
            projection_digest: self.projection_digest.clone(),
            installation_id: self.installation_id.clone(),
            installation_digest: self.installation_digest.clone(),
            expected_program_digest: self.expected_program_digest.clone(),
            actual_program_digest: self.actual_program_digest.clone(),
            program_digest: self.program_digest.clone(),
            control_digest: self.control_digest.clone(),
            interaction_id: self.interaction_id.clone(),
            expected_contract_digest: self.expected_contract_digest.clone(),
            contract_digest: self.contract_digest.clone(),
            request_realization_id: self.request_realization_id.clone(),
            execution_realization_id: self.execution_realization_id.clone(),
            control_realization_digest: self.control_realization_digest.clone(),
            requested_by: self.requested_by.clone(),
            input: self.input.clone(),
            subject: self.subject.clone(),
            baseline: self.baseline.clone(),
            baseline_summary: self.baseline_summary.clone(),
            effects: self.effects.clone(),
            state: self.state.clone(),
            preview: self.preview.clone(),
            created_at: self.created_at.clone(),
            request_idempotency_key: self.request_idempotency_key.clone(),
            preconditions: self.preconditions.clone(),
            revocation_key: self.revocation_key.clone(),
        }
    }

    /// Verifies that `self.proposal_digest` matches the canonical `boundary.control-proposal/v1` digest.
    pub fn verify_digest(&self) -> Result<(), ControlError> {
        let expected = self.without_digest().proposal_digest()?;
        if self.proposal_digest != expected {
            return Err(ControlError::AuthorityMismatch("proposal digest mismatch"));
        }
        Ok(())
    }

    /// Projects the journal-private proposal into its safe [`PublicProposal`],
    /// excluding `input`, `baseline`, `state`, `preconditions`, `idempotencyKey`,
    /// and `revocationKey`.
    #[must_use]
    pub fn to_public(&self) -> PublicProposal {
        PublicProposal {
            version: self.version,
            id: self.id.clone(),
            proposal_digest: self.proposal_digest.clone(),
            binding_digest: self.binding_digest.clone(),
            projection_digest: self.projection_digest.clone(),
            installation_id: self.installation_id.clone(),
            installation_digest: self.installation_digest.clone(),
            expected_program_digest: self.expected_program_digest.clone(),
            actual_program_digest: self.actual_program_digest.clone(),
            program_digest: self.program_digest.clone(),
            control_digest: self.control_digest.clone(),
            interaction_id: self.interaction_id.clone(),
            expected_contract_digest: self.expected_contract_digest.clone(),
            contract_digest: self.contract_digest.clone(),
            request_realization_id: self.request_realization_id.clone(),
            execution_realization_id: self.execution_realization_id.clone(),
            control_realization_digest: self.control_realization_digest.clone(),
            requested_by: self.requested_by.clone(),
            subject: self.subject.clone(),
            baseline_summary: self.baseline_summary.clone(),
            effects: self.effects.clone(),
            preview: self.preview.clone(),
            created_at: self.created_at.clone(),
        }
    }
}

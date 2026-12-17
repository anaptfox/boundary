use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Stable public diagnostic category for rejected Handoff data.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum HandoffDiagnosticCode {
    /// The wire shape or certainty/result law is invalid.
    InvalidEnvelope,
    /// The invocation or outcome names another Binding.
    StaleBinding,
    /// The invocation or outcome names another Installation.
    StaleInstallation,
    /// The interaction is absent from the pinned Binding.
    InteractionNotExposed,
    /// The requested mode is absent from the pinned Binding.
    ModeNotExposed,
    /// Expected or actual contract identity drifted.
    StaleContract,
    /// The exact realization identity drifted.
    StaleRealization,
    /// Returned portable data violates a pinned contract.
    InvalidOutcome,
    /// Raw wire payload exceeded `max_payload_bytes`.
    PayloadTooLarge,
    /// JSON nesting depth exceeded `max_json_depth`.
    PayloadTooDeep,
    /// A JSON object or array exceeded `max_container_entries`.
    PayloadContainerTooWide,
    /// A JSON string value or object key exceeded `max_string_length`.
    PayloadStringTooLong,
    /// Total JSON value nodes exceeded `max_total_nodes`.
    PayloadTooManyNodes,
}

/// Sanitized failure from validating untrusted Handoff data.
#[derive(Clone, Debug, Error, Eq, PartialEq)]
#[error("Handoff data rejected at {path}: {message}")]
pub struct HandoffError {
    pub(super) code: HandoffDiagnosticCode,
    pub(super) path: &'static str,
    pub(super) message: &'static str,
}

impl HandoffError {
    /// Returns the stable diagnostic category.
    #[must_use]
    pub const fn code(&self) -> HandoffDiagnosticCode {
        self.code
    }

    /// Returns the stable public path to the rejected field.
    #[must_use]
    pub const fn path(&self) -> &'static str {
        self.path
    }
}

/// Stable sanitized fault cause carried by a version 1 outcome.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum HandoffFaultCause {
    /// Portable input was invalid before execution.
    InvalidInput,
    /// The live Binding or Installation was revoked.
    Revoked,
    /// Admission could not produce a trusted decision.
    AdmissionFailed,
    /// Request creation failed without applying the interaction.
    RequestFailed,
    /// A realization returned data outside its contract.
    InvalidRealizationOutcome,
    /// A realization failed without exposing its implementation details.
    RealizationFailed,
    /// Invocation data was invalid.
    InvalidInvocation,
    /// Request-level idempotency key conflicted with a different existing proposal.
    IdempotencyConflict,
    /// Request-level idempotency key was permanently fenced after not-applied settlement.
    IdempotencyFenced,
    /// Host-owned commit-time preconditions failed at plan or execute time.
    PreconditionFailed,
}

/// Portable, non-secret evidence for an invalid input.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffValidationIssue {
    path: String,
    message: String,
}

impl HandoffValidationIssue {
    pub(in crate::handoff) fn invalid_input() -> Self {
        Self {
            path: "invocation.input".to_owned(),
            message: "input does not match both pinned contracts".to_owned(),
        }
    }

    /// Returns the portable validation path.
    #[must_use]
    pub fn path(&self) -> &str {
        &self.path
    }

    /// Returns the portable validation message.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }

    pub(super) fn is_valid(&self) -> bool {
        !self.path.trim().is_empty() && !self.message.trim().is_empty()
    }
}

/// Exhaustive portable version 1 result.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
#[non_exhaustive]
pub enum HandoffResult {
    /// Direct execution returned declared output.
    Returned {
        /// Portable value satisfying both pinned output contracts.
        value: Value,
    },
    /// Direct execution returned a declared portable error.
    DeclaredError {
        /// Stable definition-owned error code.
        code: String,
        /// Native error details; the complete `{ code, details }` value must
        /// satisfy both pinned error contracts.
        details: Value,
    },
    /// Request mode created public proposal data without applying the interaction.
    Proposed {
        /// Public proposal satisfying the pinned request preview schema.
        proposal: Value,
    },
    /// Admission or request policy denied before the interaction began.
    Denied {
        /// Stable host-owned denial code.
        code: String,
    },
    /// A sanitized lifecycle or realization failure.
    Fault {
        /// Stable sanitized fault cause.
        cause: HandoffFaultCause,
        /// Optional portable evidence, valid only for invalid input.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        issues: Vec<HandoffValidationIssue>,
    },
}

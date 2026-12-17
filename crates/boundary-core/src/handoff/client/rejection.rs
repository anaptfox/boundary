use serde_json::Value;
use thiserror::Error;

use super::super::protocol::{
    HandoffDiagnosticCode, HandoffError, HandoffValidationIssue, http_status_for_rejection_code,
    is_conflict_rejection_code,
};
use crate::lifecycle::InvocationCertainty;

/// Sanitized transport failure. Native messages, stacks, and fields never cross.
#[derive(Clone, Copy, Debug, Error, Eq, PartialEq)]
#[error("Handoff transport failed")]
pub struct TransportFault;

/// Validated transport-neutral protocol rejection proving dispatch did not begin.
#[derive(Clone, Debug, Error, Eq, PartialEq)]
#[error("remote protocol rejected invocation ({code}) at {path}")]
pub struct RemoteProtocolRejection {
    code: String,
    path: String,
    issues: Vec<HandoffValidationIssue>,
}

impl RemoteProtocolRejection {
    /// Constructs a validated transport-neutral protocol rejection.
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when `code` or `path` is empty or whitespace-only.
    pub fn new(code: impl Into<String>, path: impl Into<String>) -> Result<Self, HandoffError> {
        let code = code.into();
        let path = path.into();
        if code.trim().is_empty() {
            return Err(HandoffError::new(
                HandoffDiagnosticCode::InvalidInvocation,
                "rejection.code",
                "protocol rejection code must not be empty",
            ));
        }
        if path.trim().is_empty() {
            return Err(HandoffError::new(
                HandoffDiagnosticCode::InvalidInvocation,
                "rejection.path",
                "protocol rejection path must not be empty",
            ));
        }
        Ok(Self {
            code,
            path,
            issues: Vec::new(),
        })
    }

    /// Attaches portable validation issues in exact order.
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] if any issue has an empty path or message.
    pub fn with_issues(
        mut self,
        issues: Vec<HandoffValidationIssue>,
    ) -> Result<Self, HandoffError> {
        for issue in &issues {
            let _ = HandoffValidationIssue::new(issue.path(), issue.message())?;
        }
        self.issues = issues;
        Ok(self)
    }

    /// Parses a wire rejection body (`{ kind: "protocol", code, path, issues? }`).
    ///
    /// Internal rejections (`kind: "internal"`) and malformed payloads return
    /// [`TransportFault`] so unrecognized failures remain `InvocationCertainty::Unknown`.
    ///
    /// # Errors
    ///
    /// Returns [`TransportFault`] unless the payload is a valid `protocol` rejection.
    pub fn from_wire_rejection(value: &Value) -> Result<Self, TransportFault> {
        let obj = value.as_object().ok_or(TransportFault)?;
        if obj.get("kind").and_then(Value::as_str) != Some("protocol") {
            return Err(TransportFault);
        }
        let code = obj
            .get("code")
            .and_then(Value::as_str)
            .ok_or(TransportFault)?;
        let path = obj
            .get("path")
            .and_then(Value::as_str)
            .ok_or(TransportFault)?;
        if let Some(message) = obj.get("message")
            && !message.is_string()
        {
            return Err(TransportFault);
        }
        let mut issues = Vec::new();
        if let Some(raw_issues) = obj.get("issues") {
            let list = raw_issues.as_array().ok_or(TransportFault)?;
            for entry in list {
                let entry_obj = entry.as_object().ok_or(TransportFault)?;
                let issue_path = entry_obj
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or(TransportFault)?;
                let issue_message = entry_obj
                    .get("message")
                    .and_then(Value::as_str)
                    .ok_or(TransportFault)?;
                issues.push(
                    HandoffValidationIssue::new(issue_path, issue_message)
                        .map_err(|_| TransportFault)?,
                );
            }
        }
        Self::new(code, path)
            .and_then(|rejection| rejection.with_issues(issues))
            .map_err(|_| TransportFault)
    }

    /// Parses a wire rejection envelope (`{ error: { kind: "protocol", ... } }`).
    ///
    /// # Errors
    ///
    /// Returns [`TransportFault`] unless the envelope carries a valid `protocol` rejection.
    pub fn from_wire_envelope(value: &Value) -> Result<Self, TransportFault> {
        let error = value
            .as_object()
            .and_then(|obj| obj.get("error"))
            .ok_or(TransportFault)?;
        Self::from_wire_rejection(error)
    }

    /// Returns the exact Boundary diagnostic code (including forward-compatible codes).
    #[must_use]
    pub fn code(&self) -> &str {
        &self.code
    }

    /// Returns the non-secret portable location path.
    #[must_use]
    pub fn path(&self) -> &str {
        &self.path
    }

    /// Returns portable validation issues in exact wire order (empty when absent).
    #[must_use]
    pub fn issues(&self) -> &[HandoffValidationIssue] {
        &self.issues
    }

    /// Returns execution certainty, which is always `InvocationCertainty::NotStarted`.
    #[must_use]
    pub const fn certainty(&self) -> InvocationCertainty {
        InvocationCertainty::NotStarted
    }

    /// Returns whether this rejection indicates pin or surface staleness.
    #[must_use]
    pub fn is_conflict(&self) -> bool {
        is_conflict_rejection_code(&self.code)
    }

    /// Returns the HTTP framing status (`409` vs `400`) for this rejection code.
    #[must_use]
    pub fn http_status(&self) -> u16 {
        http_status_for_rejection_code(&self.code)
    }
}

impl From<&HandoffError> for RemoteProtocolRejection {
    fn from(error: &HandoffError) -> Self {
        Self {
            code: error.code().wire_code().to_owned(),
            path: error.path().to_owned(),
            issues: Vec::new(),
        }
    }
}

impl From<HandoffError> for RemoteProtocolRejection {
    fn from(error: HandoffError) -> Self {
        Self::from(&error)
    }
}

/// Failure returned by a transport-neutral [`super::HandoffTransport`] call.
#[derive(Clone, Debug, Error, Eq, PartialEq)]
pub enum HandoffTransportError {
    /// The receiver returned a validated pre-dispatch protocol rejection.
    #[error(transparent)]
    Rejected(#[from] RemoteProtocolRejection),
    /// The transport failed without proving whether dispatch occurred.
    #[error(transparent)]
    Transport(#[from] TransportFault),
}

impl HandoffTransportError {
    /// Parses a wire rejection body into `Rejected` or `Transport(TransportFault)`.
    #[must_use]
    pub fn from_wire_rejection(value: &Value) -> Self {
        RemoteProtocolRejection::from_wire_rejection(value)
            .map_or(Self::Transport(TransportFault), Self::Rejected)
    }

    /// Parses a wire rejection envelope into `Rejected` or `Transport(TransportFault)`.
    #[must_use]
    pub fn from_wire_envelope(value: &Value) -> Self {
        RemoteProtocolRejection::from_wire_envelope(value)
            .map_or(Self::Transport(TransportFault), Self::Rejected)
    }

    /// Returns what this transport failure safely proves about execution.
    #[must_use]
    pub const fn certainty(&self) -> InvocationCertainty {
        match self {
            Self::Rejected(_) => InvocationCertainty::NotStarted,
            Self::Transport(_) => InvocationCertainty::Unknown,
        }
    }
}

impl From<&HandoffError> for HandoffTransportError {
    fn from(error: &HandoffError) -> Self {
        Self::Rejected(RemoteProtocolRejection::from(error))
    }
}

impl From<HandoffError> for HandoffTransportError {
    fn from(error: HandoffError) -> Self {
        Self::Rejected(RemoteProtocolRejection::from(error))
    }
}

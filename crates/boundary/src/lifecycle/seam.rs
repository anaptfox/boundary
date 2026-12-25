//! Zero-payload seam facts, synchronous taps, sovereign audit sinks, and monotonic clocks.

use std::{sync::Arc, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{
    BindingDigest, InstallationId, InvocationCertainty, InvocationObservation,
    InvocationResultKind, ObservationError, ProjectionDigest,
};
use crate::handoff::HandoffFaultCause;

mod header;
mod sinks;

pub(crate) use header::build_seam_headers;
pub use header::{
    DeclaredEffectClass, InvalidInputDiag, InvalidInputRule, OwnedInvalidInputDiag,
    SeamIdentityHeader, TrustTier,
};
pub(crate) use sinks::elapsed_duration;
pub use sinks::{
    AuditError, AuditFuture, AuditSink, AuditWhen, MonotonicClock, SeamTap, SystemMonotonicClock,
};

/// Zero-payload discriminated invocation outcome carried by [`SeamFact::Invoked`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SeamOutcome<'a> {
    /// Direct execution returned declared output.
    Returned,
    /// Request execution proposed work without applying the interaction.
    Proposed,
    /// Direct execution returned a declared domain error (code only).
    DeclaredError {
        /// Stable definition-owned declared error code.
        code: &'a str,
    },
    /// Admission or realization policy denied the invocation before start.
    Denied {
        /// Stable host-owned denial code.
        code: &'a str,
        /// Zero-based admission stage index that denied the invocation.
        stage: usize,
    },
    /// Sanitized lifecycle, input, or realization fault.
    Fault {
        /// Stable sanitized fault cause.
        cause: HandoffFaultCause,
        /// Optional redacted schema diagnostic for invalid input.
        invalid_input: Option<InvalidInputDiag<'a>>,
    },
}

impl SeamOutcome<'_> {
    /// Returns the portable v1 result category for this outcome.
    #[must_use]
    pub const fn result_kind(&self) -> InvocationResultKind {
        match self {
            Self::Returned => InvocationResultKind::Returned,
            Self::Proposed => InvocationResultKind::Proposed,
            Self::DeclaredError { .. } => InvocationResultKind::DeclaredError,
            Self::Denied { .. } => InvocationResultKind::Denied,
            Self::Fault { .. } => InvocationResultKind::Fault,
        }
    }

    /// Converts this borrowed outcome into an owned [`OwnedSeamOutcome`].
    #[must_use]
    pub fn to_owned(&self) -> OwnedSeamOutcome {
        match *self {
            Self::Returned => OwnedSeamOutcome::Returned,
            Self::Proposed => OwnedSeamOutcome::Proposed,
            Self::DeclaredError { code } => OwnedSeamOutcome::DeclaredError {
                code: code.to_owned(),
            },
            Self::Denied { code, stage } => OwnedSeamOutcome::Denied {
                code: code.to_owned(),
                stage,
            },
            Self::Fault {
                cause,
                invalid_input,
            } => OwnedSeamOutcome::Fault {
                cause,
                invalid_input: invalid_input.map(|diag| diag.to_owned()),
            },
        }
    }
}

/// Owned counterpart of [`SeamOutcome`] for ring buffers and async queues.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum OwnedSeamOutcome {
    /// Direct execution returned declared output.
    Returned,
    /// Request execution proposed work without applying the interaction.
    Proposed,
    /// Direct execution returned a declared domain error (code only).
    DeclaredError {
        /// Stable definition-owned declared error code.
        code: String,
    },
    /// Admission or realization policy denied the invocation before start.
    Denied {
        /// Stable host-owned denial code.
        code: String,
        /// Zero-based admission stage index that denied the invocation.
        stage: usize,
    },
    /// Sanitized lifecycle, input, or realization fault.
    Fault {
        /// Stable sanitized fault cause.
        cause: HandoffFaultCause,
        /// Optional redacted schema diagnostic for invalid input.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        invalid_input: Option<OwnedInvalidInputDiag>,
    },
}

impl OwnedSeamOutcome {
    /// Borrows this owned outcome as a zero-allocation [`SeamOutcome`].
    #[must_use]
    pub fn as_borrowed(&self) -> SeamOutcome<'_> {
        match self {
            Self::Returned => SeamOutcome::Returned,
            Self::Proposed => SeamOutcome::Proposed,
            Self::DeclaredError { code } => SeamOutcome::DeclaredError { code },
            Self::Denied { code, stage } => SeamOutcome::Denied {
                code,
                stage: *stage,
            },
            Self::Fault {
                cause,
                invalid_input,
            } => SeamOutcome::Fault {
                cause: *cause,
                invalid_input: invalid_input
                    .as_ref()
                    .map(OwnedInvalidInputDiag::as_borrowed),
            },
        }
    }

    /// Returns the portable v1 result category for this outcome.
    #[must_use]
    pub const fn result_kind(&self) -> InvocationResultKind {
        match self {
            Self::Returned => InvocationResultKind::Returned,
            Self::Proposed => InvocationResultKind::Proposed,
            Self::DeclaredError { .. } => InvocationResultKind::DeclaredError,
            Self::Denied { .. } => InvocationResultKind::Denied,
            Self::Fault { .. } => InvocationResultKind::Fault,
        }
    }
}

/// Reason an invocation missed a valid bound seam entry before dispatch.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SeamMissReason {
    /// Interaction is not exposed by this binding.
    UnknownInteraction,
    /// Interaction is exposed, but the requested execution mode is disallowed.
    DisallowedMode,
    /// Handle or envelope belongs to a stale binding or mismatched projection.
    StaleBinding,
    /// The binding, an ancestor binding, or its installation was revoked.
    Revoked,
}

/// Zero-payload seam fact emitted synchronously to [`SeamTap`] and asynchronously
/// to [`AuditSink`].
///
/// Never carries raw input, output, declared-error details, denial reasons, or
/// live host context.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SeamFact<'a> {
    /// A bound interaction was invoked through the seam.
    Invoked {
        /// Pre-built immutable identity header shared via `Arc` without cloning strings.
        header: &'a Arc<SeamIdentityHeader>,
        /// Portable execution certainty.
        certainty: InvocationCertainty,
        /// Zero-payload discriminated outcome.
        outcome: SeamOutcome<'a>,
        /// Elapsed monotonic duration measured by the binding's clock, if available.
        elapsed: Option<Duration>,
        /// Optional wire input payload length in bytes.
        wire_input_bytes: Option<usize>,
        /// Optional wire output payload length in bytes.
        wire_output_bytes: Option<usize>,
    },
    /// An invocation missed the seam before reaching a valid bound interaction.
    SeamMiss {
        /// Digest of the binding that observed the miss.
        binding_digest: &'a BindingDigest,
        /// Digest of the projection pinned by this binding.
        projection_digest: &'a ProjectionDigest,
        /// Host-issued installation identity pinned by this binding.
        installation_id: &'a InstallationId,
        /// Unforgeable host-stamped trust tier.
        trust_tier: TrustTier,
        /// Optional host-stamped caller surface name.
        caller_name: Option<&'a str>,
        /// Why the invocation missed the bound seam.
        reason: SeamMissReason,
        /// Elapsed monotonic duration measured by the binding's clock, if available.
        elapsed: Option<Duration>,
    },
}

impl SeamFact<'_> {
    /// Converts this borrowed fact into an [`OwnedSeamFact`], sharing the
    /// [`SeamIdentityHeader`] in O(1) via `Arc::clone`.
    #[must_use]
    pub fn to_owned(&self) -> OwnedSeamFact {
        match *self {
            Self::Invoked {
                header,
                certainty,
                outcome,
                elapsed,
                wire_input_bytes,
                wire_output_bytes,
            } => OwnedSeamFact::Invoked {
                header: Arc::clone(header),
                certainty,
                outcome: outcome.to_owned(),
                elapsed,
                wire_input_bytes,
                wire_output_bytes,
            },
            Self::SeamMiss {
                binding_digest,
                projection_digest,
                installation_id,
                trust_tier,
                caller_name,
                reason,
                elapsed,
            } => OwnedSeamFact::SeamMiss {
                binding_digest: binding_digest.clone(),
                projection_digest: projection_digest.clone(),
                installation_id: installation_id.clone(),
                trust_tier,
                caller_name: caller_name.map(str::to_owned),
                reason,
                elapsed,
            },
        }
    }

    /// Returns whether this fact is consequential under the v1 audit predicate.
    ///
    /// A fact is non-consequential only for [`Self::Invoked`] with
    /// [`DeclaredEffectClass::ReadOnly`] and [`SeamOutcome::Returned`].
    #[must_use]
    pub fn is_consequential(&self) -> bool {
        match self {
            Self::Invoked {
                header, outcome, ..
            } => {
                header.declared_effect_class() != DeclaredEffectClass::ReadOnly
                    || !matches!(outcome, SeamOutcome::Returned)
            }
            Self::SeamMiss { .. } => true,
        }
    }

    /// Converts an [`Self::Invoked`] fact into a portable v1 [`InvocationObservation`],
    /// stripping all non-portable seam fields (`elapsed`, `wire_input_bytes`,
    /// `wire_output_bytes`, `trust_tier`, `caller_name`, `declared_effect_class`,
    /// denial `stage`, and `invalid_input`).
    ///
    /// # Errors
    /// Returns [`ObservationError`] on [`Self::SeamMiss`], contradictory certainty
    /// or mode/result combinations, or non-canonical correlation JSON.
    pub fn to_observation(
        &self,
        correlation: Option<Value>,
    ) -> Result<InvocationObservation, ObservationError> {
        let Self::Invoked {
            header,
            certainty,
            outcome,
            ..
        } = self
        else {
            return Err(ObservationError::new(
                "cannot convert SeamMiss fact to InvocationObservation",
            ));
        };
        let mut event = Map::new();
        event.insert("version".to_owned(), json!(1));
        event.insert("bindingDigest".to_owned(), json!(header.binding_digest()));
        event.insert(
            "projectionDigest".to_owned(),
            json!(header.projection_digest()),
        );
        event.insert("installationId".to_owned(), json!(header.installation_id()));
        event.insert(
            "installationDigest".to_owned(),
            json!(header.installation_digest()),
        );
        event.insert("interactionId".to_owned(), json!(header.interaction_id()));
        event.insert(
            "expectedContractDigest".to_owned(),
            json!(header.expected_contract_digest()),
        );
        event.insert(
            "actualContractDigest".to_owned(),
            json!(header.actual_contract_digest()),
        );
        event.insert("mode".to_owned(), json!(header.mode()));
        event.insert("realizationId".to_owned(), json!(header.realization_id()));
        event.insert("certainty".to_owned(), json!(certainty));
        event.insert("resultKind".to_owned(), json!(outcome.result_kind()));
        event.insert("reads".to_owned(), json!(header.reads()));
        event.insert("changes".to_owned(), json!(header.changes()));
        if let Some(correlation) = correlation {
            event.insert("correlation".to_owned(), correlation);
        }
        InvocationObservation::from_value(Value::Object(event))
    }
}

/// Owned counterpart of [`SeamFact`] holding `Arc<SeamIdentityHeader>` for O(1)
/// zero-string-clone storage in ring buffers.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OwnedSeamFact {
    /// A bound interaction was invoked through the seam.
    Invoked {
        /// Pre-built immutable identity header shared via `Arc`.
        header: Arc<SeamIdentityHeader>,
        /// Portable execution certainty.
        certainty: InvocationCertainty,
        /// Zero-payload discriminated owned outcome.
        outcome: OwnedSeamOutcome,
        /// Elapsed monotonic duration measured by the binding's clock, if available.
        elapsed: Option<Duration>,
        /// Optional wire input payload length in bytes.
        wire_input_bytes: Option<usize>,
        /// Optional wire output payload length in bytes.
        wire_output_bytes: Option<usize>,
    },
    /// An invocation missed the seam before reaching a valid bound interaction.
    SeamMiss {
        /// Digest of the binding that observed the miss.
        binding_digest: BindingDigest,
        /// Digest of the projection pinned by this binding.
        projection_digest: ProjectionDigest,
        /// Host-issued installation identity pinned by this binding.
        installation_id: InstallationId,
        /// Unforgeable host-stamped trust tier.
        trust_tier: TrustTier,
        /// Optional host-stamped caller surface name.
        caller_name: Option<String>,
        /// Why the invocation missed the bound seam.
        reason: SeamMissReason,
        /// Elapsed monotonic duration measured by the binding's clock, if available.
        elapsed: Option<Duration>,
    },
}

impl OwnedSeamFact {
    /// Borrows this owned fact as a zero-allocation [`SeamFact`].
    #[must_use]
    pub fn as_borrowed(&self) -> SeamFact<'_> {
        match self {
            Self::Invoked {
                header,
                certainty,
                outcome,
                elapsed,
                wire_input_bytes,
                wire_output_bytes,
            } => SeamFact::Invoked {
                header,
                certainty: *certainty,
                outcome: outcome.as_borrowed(),
                elapsed: *elapsed,
                wire_input_bytes: *wire_input_bytes,
                wire_output_bytes: *wire_output_bytes,
            },
            Self::SeamMiss {
                binding_digest,
                projection_digest,
                installation_id,
                trust_tier,
                caller_name,
                reason,
                elapsed,
            } => SeamFact::SeamMiss {
                binding_digest,
                projection_digest,
                installation_id,
                trust_tier: *trust_tier,
                caller_name: caller_name.as_deref(),
                reason: *reason,
                elapsed: *elapsed,
            },
        }
    }

    /// Returns whether this fact is consequential under the v1 audit predicate.
    #[must_use]
    pub fn is_consequential(&self) -> bool {
        self.as_borrowed().is_consequential()
    }

    /// Converts an [`Self::Invoked`] fact into a portable v1 [`InvocationObservation`].
    ///
    /// # Errors
    /// Returns [`ObservationError`] on [`Self::SeamMiss`] or invalid observation data.
    pub fn to_observation(
        &self,
        correlation: Option<Value>,
    ) -> Result<InvocationObservation, ObservationError> {
        self.as_borrowed().to_observation(correlation)
    }
}

use super::bounds::HandoffLimits;
use super::protocol::{
    HandoffError, HandoffFaultCause, HandoffInvocation, HandoffOutcome, HandoffResult,
    HandoffValidationIssue, input_is_valid, validate_invocation_with_limits,
    validate_outcome_with_limits,
};
use crate::lifecycle::{
    Admission, Binding, BindingManifest, InteractionMode, InvocationCertainty,
    PortableInvocationOutcome,
};

/// Checked transport-neutral server boundary over one live Binding.
pub struct CheckedHandoff<'a, Context: Sync + ?Sized, A> {
    binding: &'a Binding<Context, A>,
    limits: HandoffLimits,
}

impl<Context: Sync + ?Sized, A> CheckedHandoff<'_, Context, A> {
    /// Returns the exact data-only handshake manifest.
    #[must_use]
    pub const fn manifest(&self) -> &BindingManifest {
        self.binding.manifest()
    }

    /// Returns the structural bounds enforced by this server boundary.
    #[must_use]
    pub const fn limits(&self) -> HandoffLimits {
        self.limits
    }

    /// Overrides the structural bounds enforced by this server boundary.
    #[must_use]
    pub const fn with_limits(mut self, limits: HandoffLimits) -> Self {
        self.limits = limits;
        self
    }
}

impl<Context, A> CheckedHandoff<'_, Context, A>
where
    Context: Sync + ?Sized + 'static,
    A: Admission<Context>,
{
    /// Validates and executes one exact invocation without retry or rebinding.
    ///
    /// Enforces this boundary's configured [`HandoffLimits`] (defaulting to
    /// [`HandoffLimits::DEFAULT`]) before schema validation and dispatch.
    /// The caller context is invocation-scoped and reaches admission and the
    /// installed realization by exact reference.
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] for structural bound violations or identity
    /// drift before dispatch. Invalid live outcomes are converted into
    /// identity-bearing sanitized faults.
    pub async fn invoke(
        &self,
        invocation: HandoffInvocation,
        context: &Context,
    ) -> Result<HandoffOutcome, HandoffError> {
        self.invoke_with_limits(invocation, context, self.limits)
            .await
    }

    /// Validates and executes one exact invocation under explicit [`HandoffLimits`].
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] for structural bound violations or identity
    /// drift before dispatch. Invalid live outcomes are converted into
    /// identity-bearing sanitized faults.
    pub async fn invoke_with_limits(
        &self,
        invocation: HandoffInvocation,
        context: &Context,
        limits: HandoffLimits,
    ) -> Result<HandoffOutcome, HandoffError> {
        let interaction =
            validate_invocation_with_limits(self.binding.manifest(), &invocation, limits)?;
        if !input_is_valid(self.binding.manifest(), &invocation) {
            return HandoffOutcome::new(
                &invocation,
                InvocationCertainty::NotStarted,
                HandoffResult::Fault {
                    cause: HandoffFaultCause::InvalidInput,
                    issues: vec![HandoffValidationIssue::invalid_input()],
                },
            );
        }
        let portable = self
            .binding
            .caller()
            .invoke_portable(
                context,
                interaction,
                invocation.input().clone(),
                invocation.request_meta().cloned(),
            )
            .await;
        let (certainty, result) = portable_result(portable);
        if let Ok(outcome) = HandoffOutcome::new(&invocation, certainty, result)
            && validate_outcome_with_limits(self.binding.manifest(), &outcome, limits).is_ok()
        {
            return Ok(outcome);
        }
        invalid_live_outcome(&invocation)
    }

    /// Parses raw wire bytes under this boundary's [`HandoffLimits`] and invokes once.
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when raw byte/structural bounds, JSON decoding,
    /// or identity pins fail before dispatch.
    pub async fn invoke_wire_bytes(
        &self,
        raw: &[u8],
        context: &Context,
    ) -> Result<HandoffOutcome, HandoffError> {
        self.invoke_wire_bytes_with_limits(raw, context, self.limits)
            .await
    }

    /// Parses raw wire bytes under explicit [`HandoffLimits`] and invokes once.
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when raw byte/structural bounds, JSON decoding,
    /// or identity pins fail before dispatch.
    pub async fn invoke_wire_bytes_with_limits(
        &self,
        raw: &[u8],
        context: &Context,
        limits: HandoffLimits,
    ) -> Result<HandoffOutcome, HandoffError> {
        let invocation = HandoffInvocation::from_wire_bytes_with_limits(raw, limits)?;
        self.invoke_with_limits(invocation, context, limits).await
    }
}

fn invalid_live_outcome(invocation: &HandoffInvocation) -> Result<HandoffOutcome, HandoffError> {
    let (certainty, cause) = match invocation.mode() {
        InteractionMode::Direct => (
            InvocationCertainty::Unknown,
            HandoffFaultCause::InvalidRealizationOutcome,
        ),
        InteractionMode::Request => (
            InvocationCertainty::NotStarted,
            HandoffFaultCause::RequestFailed,
        ),
    };
    HandoffOutcome::new(
        invocation,
        certainty,
        HandoffResult::Fault {
            cause,
            issues: Vec::new(),
        },
    )
}

/// Creates a checked server boundary over one exact live Binding using [`HandoffLimits::DEFAULT`].
#[must_use]
pub const fn checked_handoff<Context: Sync + ?Sized, A>(
    binding: &Binding<Context, A>,
) -> CheckedHandoff<'_, Context, A> {
    checked_handoff_with_limits(binding, HandoffLimits::DEFAULT)
}

/// Creates a checked server boundary over one exact live Binding with explicit [`HandoffLimits`].
#[must_use]
pub const fn checked_handoff_with_limits<Context: Sync + ?Sized, A>(
    binding: &Binding<Context, A>,
    limits: HandoffLimits,
) -> CheckedHandoff<'_, Context, A> {
    CheckedHandoff { binding, limits }
}

fn portable_result(outcome: PortableInvocationOutcome) -> (InvocationCertainty, HandoffResult) {
    match outcome {
        PortableInvocationOutcome::Returned(value) => (
            InvocationCertainty::Completed,
            HandoffResult::Returned { value },
        ),
        PortableInvocationOutcome::Declared { code, details } => (
            InvocationCertainty::Completed,
            HandoffResult::DeclaredError { code, details },
        ),
        PortableInvocationOutcome::Proposed(proposal) => (
            InvocationCertainty::NotStarted,
            HandoffResult::Proposed { proposal },
        ),
        PortableInvocationOutcome::Denied(code) => (
            InvocationCertainty::NotStarted,
            HandoffResult::Denied { code },
        ),
        PortableInvocationOutcome::Fault { cause, certainty } => (
            certainty,
            HandoffResult::Fault {
                cause,
                issues: Vec::new(),
            },
        ),
    }
}

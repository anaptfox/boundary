use serde_json::Value;

use crate::control::idempotency::json_equals;
use crate::control::{
    ApplyPermit, AttemptRecord, ControlError, ControlFault, NormalizedInput, ReceiptRecord,
    Timestamp,
};

/// Lifecycle phase at which host-owned preconditions are evaluated.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PreconditionPhase {
    /// Plan / proposal arrival phase.
    Plan,
    /// Execute preflight phase (before `policy.preflight` and `begin_attempt`).
    Execute,
}

/// Successful application data awaiting independent verification.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApplyResult {
    output: Vec<u8>,
    evidence: Vec<u8>,
}

impl ApplyResult {
    /// Constructs encoded output plus host-defined verification evidence.
    pub fn new(output: Vec<u8>, evidence: Vec<u8>) -> Result<Self, ControlError> {
        if output.len() > 16 * 1024 * 1024 {
            return Err(ControlError::InvalidValue("output exceeds size limit"));
        }
        if evidence.len() > 4 * 1024 * 1024 {
            return Err(ControlError::InvalidValue("evidence exceeds size limit"));
        }
        Ok(Self { output, evidence })
    }

    /// Returns encoded interaction output.
    #[must_use]
    pub fn output(&self) -> &[u8] {
        &self.output
    }
    /// Returns host-defined verification evidence.
    #[must_use]
    pub fn evidence(&self) -> &[u8] {
        &self.evidence
    }
}

/// Failure classification returned from the mutation boundary.
#[derive(Debug)]
pub enum ApplyFailure<E> {
    /// The effect is known not to have happened.
    NotApplied(E),
    /// The effect may have happened.
    Uncertain(E),
}

/// Independent verification result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verification {
    /// Evidence and observed state establish completion.
    Completed,
    /// Observed state establishes that the effect did not happen.
    NotApplied(ControlFault),
    /// Observed state cannot establish either result.
    Uncertain(ControlFault),
}

/// Recovery classification. It deliberately has no apply capability.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reconciliation {
    /// Recovery found an applied result, which must still be verified.
    Applied(ApplyResult),
    /// Recovery established that the effect did not happen.
    NotApplied(ControlFault),
    /// Recovery remains unable to classify the attempt.
    Uncertain(ControlFault),
}

/// Read-only context available to recovery code.
#[derive(Clone, Copy, Debug)]
pub struct ReconcileContext<'a> {
    attempt: &'a AttemptRecord,
    previous: Option<&'a ReceiptRecord>,
    now: Timestamp,
}

impl<'a> ReconcileContext<'a> {
    pub(crate) fn new(
        attempt: &'a AttemptRecord,
        previous: Option<&'a ReceiptRecord>,
        now: Timestamp,
    ) -> Self {
        Self {
            attempt,
            previous,
            now,
        }
    }

    /// Returns the attempt being recovered.
    #[must_use]
    pub const fn attempt(&self) -> &AttemptRecord {
        self.attempt
    }
    /// Returns the prior uncertain receipt, if one exists.
    #[must_use]
    pub const fn previous_receipt(&self) -> Option<&ReceiptRecord> {
        self.previous
    }
    /// Returns the recovery clock instant.
    #[must_use]
    pub const fn now(&self) -> Timestamp {
        self.now
    }
}

/// Changing-interaction adapter used by [`crate::control::ControlledHandler`].
pub trait ControlledEffect {
    /// Classified apply fault converted into a sanitized durable fault.
    type ApplyError: Into<ControlFault>;
    /// Verification fault converted into a sanitized durable fault.
    type VerifyError: Into<ControlFault>;
    /// Reconciliation fault converted into a sanitized durable fault.
    type ReconcileError: Into<ControlFault>;

    /// Applies the effect. The non-cloneable permit must reach the fenced mutation.
    fn apply(
        &mut self,
        input: &NormalizedInput,
        permit: ApplyPermit,
    ) -> Result<ApplyResult, ApplyFailure<Self::ApplyError>>;

    /// Independently verifies a reported applied result.
    fn verify(
        &mut self,
        input: &NormalizedInput,
        applied: &ApplyResult,
    ) -> Result<Verification, Self::VerifyError>;

    /// Classifies a previous attempt without applying it again.
    fn reconcile(
        &mut self,
        input: &NormalizedInput,
        context: ReconcileContext<'_>,
    ) -> Result<Reconciliation, Self::ReconcileError>;

    /// Optional pure baseline snapshot returned by planning (`plan.baseline`),
    /// used as the fallback when `check_precondition` is not overridden.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when baseline inspection fails.
    fn plan_baseline(&mut self, _input: &NormalizedInput) -> Result<Option<Value>, ControlError> {
        Ok(None)
    }

    /// Evaluates host-owned commit-time preconditions against live host state.
    ///
    /// Evaluated at both `PreconditionPhase::Plan` and `PreconditionPhase::Execute`.
    /// Defaults to comparing [`Self::plan_baseline`] against `preconditions`,
    /// failing closed (`Ok(false)`) when no baseline is supplied.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when precondition evaluation fails.
    fn check_precondition(
        &mut self,
        input: &NormalizedInput,
        preconditions: &Value,
        _phase: PreconditionPhase,
    ) -> Result<bool, ControlError> {
        Ok(self
            .plan_baseline(input)?
            .is_some_and(|baseline| json_equals(&baseline, preconditions)))
    }
}

use std::{convert::Infallible, error::Error};

use crate::control::{
    Actor, ApprovalRecord, AttemptRecord, GrantRecord, InteractionIdempotencyKey, ProposalRecord,
    ReceiptRecord,
};

/// Policy hooks evaluated independently at request, approval, and grant time.
pub trait ControlPolicy {
    /// Policy evaluation error or rejection.
    type Error: Error + Send + Sync + 'static;

    /// Evaluates a fully formed proposal before it is stored.
    fn request(&self, proposal: &ProposalRecord) -> Result<(), Self::Error>;

    /// Evaluates an approval or denial before it is stored.
    fn approve(
        &self,
        proposal: &ProposalRecord,
        approval: &ApprovalRecord,
    ) -> Result<(), Self::Error>;

    /// Evaluates a bounded grant before it is stored.
    fn grant(
        &self,
        proposal: &ProposalRecord,
        approval: &ApprovalRecord,
        grant: &GrantRecord,
    ) -> Result<(), Self::Error>;

    /// Evaluates an executor and idempotency key before an attempt is created.
    fn execute(
        &self,
        proposal: &ProposalRecord,
        grant: &GrantRecord,
        owner: &Actor,
        idempotency_key: &InteractionIdempotencyKey,
    ) -> Result<(), Self::Error>;

    /// Evaluates preflight budget/policy checks after `check_precondition` and before `begin_attempt`.
    fn preflight(
        &self,
        _proposal: &ProposalRecord,
        _grant: &GrantRecord,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    /// Evaluates recovery before an expired attempt lease is claimed.
    fn reconcile(
        &self,
        attempt: &AttemptRecord,
        previous: Option<&ReceiptRecord>,
        owner: &Actor,
    ) -> Result<(), Self::Error>;
}

/// Policy that accepts every well-formed transition.
#[derive(Clone, Copy, Debug, Default)]
pub struct AllowAll;

impl ControlPolicy for AllowAll {
    type Error = Infallible;

    fn request(&self, _proposal: &ProposalRecord) -> Result<(), Self::Error> {
        Ok(())
    }

    fn approve(
        &self,
        _proposal: &ProposalRecord,
        _approval: &ApprovalRecord,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    fn grant(
        &self,
        _proposal: &ProposalRecord,
        _approval: &ApprovalRecord,
        _grant: &GrantRecord,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    fn execute(
        &self,
        _proposal: &ProposalRecord,
        _grant: &GrantRecord,
        _owner: &Actor,
        _idempotency_key: &InteractionIdempotencyKey,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    fn reconcile(
        &self,
        _attempt: &AttemptRecord,
        _previous: Option<&ReceiptRecord>,
        _owner: &Actor,
    ) -> Result<(), Self::Error> {
        Ok(())
    }
}

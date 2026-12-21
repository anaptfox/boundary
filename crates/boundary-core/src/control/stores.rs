#![allow(clippy::missing_errors_doc)]
// Store traits return implementor-defined errors; each method documents the
// failed host action while the concrete adapter owns its recovery contract.

use std::error::Error;

use super::outcome::store_error;
use super::{
    ApprovalId, ApprovalRecord, ControlError, GrantId, GrantRecord, ProposalId, ProposalRecord,
    RequestIdempotencyTuple, Timestamp,
};

mod effect;
mod journal;
mod policy;

pub use effect::{
    ApplyFailure, ApplyResult, ControlledEffect, PreconditionPhase, ReconcileContext,
    Reconciliation, Verification,
};
pub use journal::{BeginAttempt, CommitReceipt, ExecutionJournal, LeaseClaim, LeaseRequest};
pub use policy::{AllowAll, ControlPolicy};

/// Stage-specific identifier requested from a host source.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdKind {
    /// Proposal identity.
    Proposal,
    /// Approval identity.
    Approval,
    /// Grant identity.
    Grant,
    /// Attempt identity.
    Attempt,
    /// Lease identity.
    Lease,
    /// Claim identity.
    Claim,
    /// Receipt identity.
    Receipt,
}

/// A fallible source of typed time values.
pub trait Clock {
    /// Host clock error.
    type Error: Error + Send + Sync + 'static;

    /// Returns the current host time.
    fn now(&self) -> Result<Timestamp, Self::Error>;
}

/// A fallible source of durable identifiers.
pub trait IdSource {
    /// Host identifier-source error.
    type Error: Error + Send + Sync + 'static;

    /// Returns a fresh textual id for the requested stage.
    fn next_id(&mut self, kind: IdKind) -> Result<String, Self::Error>;
}

/// Result of inserting immutable authority state by id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StoreInsert<T> {
    /// The supplied record won the compare-and-swap.
    Inserted,
    /// The id was already occupied by this returned record.
    Existing(T),
}

/// Durable storage for the request, approval, and grant stages.
pub trait AuthorityStore {
    /// Storage error.
    type Error: Error + Send + Sync + 'static;

    /// Inserts an immutable proposal by id.
    fn insert_proposal(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, Self::Error>;

    /// Loads a proposal by id.
    fn proposal(&self, id: &ProposalId) -> Result<Option<ProposalRecord>, Self::Error>;

    /// Inserts an immutable approval by id.
    fn insert_approval(
        &mut self,
        record: ApprovalRecord,
    ) -> Result<StoreInsert<ApprovalRecord>, Self::Error>;

    /// Loads an approval by id.
    fn approval(&self, id: &ApprovalId) -> Result<Option<ApprovalRecord>, Self::Error>;

    /// Inserts an immutable grant by id.
    fn insert_grant(
        &mut self,
        record: GrantRecord,
    ) -> Result<StoreInsert<GrantRecord>, Self::Error>;

    /// Loads a grant by id.
    fn grant(&self, id: &GrantId) -> Result<Option<GrantRecord>, Self::Error>;

    /// Looks up a proposal by W5 `(requestedBy, interactionId, idempotencyKey)`.
    fn proposal_by_idempotency_key(
        &self,
        _tuple: &RequestIdempotencyTuple,
    ) -> Result<Option<ProposalRecord>, ControlError> {
        Err(ControlError::Store(
            "authority store does not implement proposal_by_idempotency_key".to_owned(),
        ))
    }

    /// Inserts an immutable proposal, indexing its optional request idempotency tuple atomically.
    fn insert_proposal_idempotent(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, ControlError> {
        if record.request_idempotency_key().is_some() {
            return Err(ControlError::Store(
                "authority store does not implement insert_proposal_idempotent".to_owned(),
            ));
        }
        self.insert_proposal(record).map_err(store_error)
    }

    /// Reports whether `(requestedBy, interactionId, idempotencyKey)` is permanently fenced
    /// by a prior `not-applied` settlement tombstone.
    fn is_not_applied_fenced(
        &self,
        _tuple: &RequestIdempotencyTuple,
    ) -> Result<bool, ControlError> {
        Err(ControlError::Store(
            "authority store does not implement is_not_applied_fenced".to_owned(),
        ))
    }

    /// Permanently records a `notAppliedFence` tombstone for `(requestedBy, interactionId, idempotencyKey)`.
    fn record_not_applied_fence(
        &mut self,
        _tuple: RequestIdempotencyTuple,
    ) -> Result<(), ControlError> {
        Err(ControlError::Store(
            "authority store does not implement record_not_applied_fence".to_owned(),
        ))
    }
}

use std::error::Error;

use crate::control::{
    Actor, AttemptId, AttemptRecord, ClaimId, ControlError, ControlInteractionRef,
    InteractionIdempotencyKey, LeaseId, LeaseRecord, ReceiptId, ReceiptRecord, Timestamp,
};

/// Compare-and-swap result for an idempotent attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BeginAttempt {
    /// This caller durably created the attempt and is allowed to seek a permit.
    Started(AttemptRecord),
    /// An attempt already owns this interaction-scoped idempotency key.
    Existing(AttemptRecord),
}

/// Request passed to the journal for atomic lease allocation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LeaseRequest {
    attempt_id: AttemptId,
    lease_id: LeaseId,
    claim_id: ClaimId,
    owner: Actor,
    now: Timestamp,
    expires_at: Timestamp,
}

impl LeaseRequest {
    pub(crate) fn new(
        attempt_id: AttemptId,
        lease_id: LeaseId,
        claim_id: ClaimId,
        owner: Actor,
        now: Timestamp,
        expires_at: Timestamp,
    ) -> Self {
        Self {
            attempt_id,
            lease_id,
            claim_id,
            owner,
            now,
            expires_at,
        }
    }

    /// Returns the target attempt.
    #[must_use]
    pub fn attempt_id(&self) -> &AttemptId {
        &self.attempt_id
    }
    /// Returns the proposed lease id.
    #[must_use]
    pub fn lease_id(&self) -> &LeaseId {
        &self.lease_id
    }
    /// Returns the unique claim id.
    #[must_use]
    pub fn claim_id(&self) -> &ClaimId {
        &self.claim_id
    }
    /// Returns the claiming executor.
    #[must_use]
    pub fn owner(&self) -> &Actor {
        &self.owner
    }
    /// Returns the comparison time.
    #[must_use]
    pub const fn now(&self) -> Timestamp {
        self.now
    }
    /// Returns the desired exclusive expiration time.
    #[must_use]
    pub const fn expires_at(&self) -> Timestamp {
        self.expires_at
    }
}

/// Atomic lease-claim result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LeaseClaim {
    /// The journal allocated a new monotonic fence to this claim.
    Acquired(LeaseRecord),
    /// Another executor retains a live lease.
    Live(LeaseRecord),
}

/// Atomic receipt-commit result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommitReceipt {
    /// The receipt was committed under the supplied fence.
    Committed(ReceiptRecord),
    /// Another terminal or uncertain receipt already occupies the slot.
    Existing(ReceiptRecord),
    /// The supplied lease no longer owns the current fence.
    LeaseLost,
}

/// Durable journal for attempts, fenced leases, and receipts.
pub trait ExecutionJournal {
    /// Journal error.
    type Error: Error + Send + Sync + 'static;

    /// Atomically creates an attempt by `(interaction, idempotency_key)`.
    fn begin_attempt(&mut self, attempt: AttemptRecord) -> Result<BeginAttempt, Self::Error>;

    /// Loads an attempt by id for explicit recovery.
    fn attempt(&self, attempt_id: &AttemptId) -> Result<Option<AttemptRecord>, Self::Error>;

    /// Atomically claims an unleased or expired attempt and allocates its next fence.
    fn claim_lease(&mut self, request: LeaseRequest) -> Result<LeaseClaim, Self::Error>;

    /// Loads the current receipt for an attempt.
    fn receipt(&self, attempt_id: &AttemptId) -> Result<Option<ReceiptRecord>, Self::Error>;

    /// Commits a receipt if the lease still owns the current fence.
    ///
    /// `expected` is `None` for the first receipt or the prior uncertain receipt
    /// id when reconciliation resolves it.
    fn commit_receipt(
        &mut self,
        expected: Option<&ReceiptId>,
        lease: &LeaseRecord,
        receipt: ReceiptRecord,
    ) -> Result<CommitReceipt, Self::Error>;

    /// Looks up an existing attempt by `(interaction, idempotency_key)` without mutating state.
    fn attempt_by_key(
        &self,
        _interaction: &ControlInteractionRef,
        _idempotency_key: &InteractionIdempotencyKey,
    ) -> Result<Option<AttemptRecord>, ControlError> {
        Err(ControlError::Store(
            "execution journal does not implement attempt_by_key".to_owned(),
        ))
    }

    /// Returns all currently in-flight (non-terminal) attempt ids pinned to `revocation_key`.
    fn in_flight_attempts_for_revocation_key(
        &self,
        _revocation_key: &str,
    ) -> Result<Vec<AttemptId>, ControlError> {
        Err(ControlError::Store(
            "execution journal does not implement in_flight_attempts_for_revocation_key".to_owned(),
        ))
    }
}

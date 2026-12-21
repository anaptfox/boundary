//! Deterministic host adapters for examples and tests.
//!
//! The store is process-local and is not durable. Production hosts should
//! implement the same CAS contracts using transactional persistence.

use std::{
    convert::Infallible,
    error::Error,
    fmt,
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use super::{
    Actor, ApprovalId, ApprovalRecord, AsyncAuthorityStore, AsyncExecutionJournal, AttemptId,
    AttemptRecord, AuthorityStore, BeginAttempt, Clock, CommitReceipt, ControlError,
    ControlInteractionRef, DurationMillis, ExecutionJournal, GrantId, GrantRecord, IdKind,
    IdSource, InteractionIdempotencyKey, LeaseClaim, LeaseRecord, LeaseRequest, ProposalId,
    ProposalRecord, ReceiptId, ReceiptRecord, RequestIdempotencyTuple, StoreInsert, Timestamp,
};

mod store;

pub use store::InMemoryControlStore;

/// Error raised by deterministic test adapters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestUtilError(String);

impl fmt::Display for TestUtilError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl Error for TestUtilError {}

impl From<ControlError> for TestUtilError {
    fn from(error: ControlError) -> Self {
        Self(error.to_string())
    }
}

/// Cloneable manually controlled clock for deterministic recovery tests.
#[derive(Clone, Debug)]
pub struct ManualClock(Arc<AtomicU64>);

impl ManualClock {
    /// Creates a clock at `millis` since the test's chosen epoch.
    #[must_use]
    pub fn new(millis: u64) -> Self {
        Self(Arc::new(AtomicU64::new(millis)))
    }

    /// Sets the current test time.
    pub fn set(&self, millis: u64) {
        self.0.store(millis, Ordering::SeqCst);
    }

    /// Advances the clock with overflow checking.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when the timestamp would overflow.
    pub fn advance(&self, duration: DurationMillis) -> Result<Timestamp, ControlError> {
        let mut current = self.0.load(Ordering::SeqCst);
        loop {
            let next = Timestamp::from_millis(current)
                .checked_add(duration)?
                .as_millis();
            match self
                .0
                .compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return Ok(Timestamp::from_millis(next)),
                Err(observed) => current = observed,
            }
        }
    }
}

impl Clock for ManualClock {
    type Error = Infallible;

    fn now(&self) -> Result<Timestamp, Self::Error> {
        Ok(Timestamp::from_millis(self.0.load(Ordering::SeqCst)))
    }
}

/// Deterministic, fallible identifier source for examples and tests.
#[derive(Clone, Debug)]
pub struct DeterministicIds {
    prefix: String,
    next: u64,
}

impl DeterministicIds {
    /// Creates an id source using a validated prefix.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when `prefix` is not a valid bounded token.
    pub fn new(prefix: impl Into<String>) -> Result<Self, ControlError> {
        let prefix = Actor::new(prefix)?.as_str().to_owned();
        Ok(Self { prefix, next: 0 })
    }
}

impl Default for DeterministicIds {
    fn default() -> Self {
        Self {
            prefix: "test".to_owned(),
            next: 0,
        }
    }
}

impl IdSource for DeterministicIds {
    type Error = TestUtilError;

    fn next_id(&mut self, kind: IdKind) -> Result<String, Self::Error> {
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| TestUtilError("identifier sequence overflow".to_owned()))?;
        Ok(format!("{}-{kind:?}-{}", self.prefix, self.next))
    }
}

impl AsyncAuthorityStore for InMemoryControlStore {
    type Error = TestUtilError;

    fn insert_proposal(
        &mut self,
        record: ProposalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ProposalRecord>, Self::Error>> + Send {
        std::future::ready(AuthorityStore::insert_proposal(self, record))
    }

    fn proposal<'a>(
        &'a self,
        id: &'a ProposalId,
    ) -> impl Future<Output = Result<Option<ProposalRecord>, Self::Error>> + Send + 'a {
        std::future::ready(AuthorityStore::proposal(self, id))
    }

    fn insert_approval(
        &mut self,
        record: ApprovalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ApprovalRecord>, Self::Error>> + Send {
        std::future::ready(AuthorityStore::insert_approval(self, record))
    }

    fn approval<'a>(
        &'a self,
        id: &'a ApprovalId,
    ) -> impl Future<Output = Result<Option<ApprovalRecord>, Self::Error>> + Send + 'a {
        std::future::ready(AuthorityStore::approval(self, id))
    }

    fn insert_grant(
        &mut self,
        record: GrantRecord,
    ) -> impl Future<Output = Result<StoreInsert<GrantRecord>, Self::Error>> + Send {
        std::future::ready(AuthorityStore::insert_grant(self, record))
    }

    fn grant<'a>(
        &'a self,
        id: &'a GrantId,
    ) -> impl Future<Output = Result<Option<GrantRecord>, Self::Error>> + Send + 'a {
        std::future::ready(AuthorityStore::grant(self, id))
    }

    fn proposal_by_idempotency_key<'a>(
        &'a self,
        tuple: &'a RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<Option<ProposalRecord>, ControlError>> + Send + 'a {
        std::future::ready(AuthorityStore::proposal_by_idempotency_key(self, tuple))
    }

    fn insert_proposal_idempotent(
        &mut self,
        record: ProposalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ProposalRecord>, ControlError>> + Send {
        std::future::ready(AuthorityStore::insert_proposal_idempotent(self, record))
    }

    fn is_not_applied_fenced<'a>(
        &'a self,
        tuple: &'a RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<bool, ControlError>> + Send + 'a {
        std::future::ready(AuthorityStore::is_not_applied_fenced(self, tuple))
    }

    fn record_not_applied_fence(
        &mut self,
        tuple: RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<(), ControlError>> + Send {
        std::future::ready(AuthorityStore::record_not_applied_fence(self, tuple))
    }
}

impl AsyncExecutionJournal for InMemoryControlStore {
    type Error = TestUtilError;

    fn begin_attempt(
        &mut self,
        attempt: AttemptRecord,
    ) -> impl Future<Output = Result<BeginAttempt, Self::Error>> + Send {
        std::future::ready(ExecutionJournal::begin_attempt(self, attempt))
    }

    fn attempt<'a>(
        &'a self,
        attempt_id: &'a AttemptId,
    ) -> impl Future<Output = Result<Option<AttemptRecord>, Self::Error>> + Send + 'a {
        std::future::ready(ExecutionJournal::attempt(self, attempt_id))
    }

    fn claim_lease(
        &mut self,
        request: LeaseRequest,
    ) -> impl Future<Output = Result<LeaseClaim, Self::Error>> + Send {
        std::future::ready(ExecutionJournal::claim_lease(self, request))
    }

    fn receipt<'a>(
        &'a self,
        attempt_id: &'a AttemptId,
    ) -> impl Future<Output = Result<Option<ReceiptRecord>, Self::Error>> + Send + 'a {
        std::future::ready(ExecutionJournal::receipt(self, attempt_id))
    }

    fn commit_receipt<'a>(
        &'a mut self,
        expected: Option<&'a ReceiptId>,
        lease: &'a LeaseRecord,
        receipt: ReceiptRecord,
    ) -> impl Future<Output = Result<CommitReceipt, Self::Error>> + Send + 'a {
        std::future::ready(ExecutionJournal::commit_receipt(
            self, expected, lease, receipt,
        ))
    }

    fn attempt_by_key<'a>(
        &'a self,
        interaction: &'a ControlInteractionRef,
        idempotency_key: &'a InteractionIdempotencyKey,
    ) -> impl Future<Output = Result<Option<AttemptRecord>, ControlError>> + Send + 'a {
        std::future::ready(ExecutionJournal::attempt_by_key(
            self,
            interaction,
            idempotency_key,
        ))
    }

    fn in_flight_attempts_for_revocation_key<'a>(
        &'a self,
        revocation_key: &'a str,
    ) -> impl Future<Output = Result<Vec<AttemptId>, ControlError>> + Send + 'a {
        std::future::ready(ExecutionJournal::in_flight_attempts_for_revocation_key(
            self,
            revocation_key,
        ))
    }
}

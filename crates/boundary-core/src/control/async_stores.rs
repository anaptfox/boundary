#![allow(clippy::missing_errors_doc)]
// Async store traits return implementor-defined errors; each method documents
// the failed host action while the concrete adapter owns its recovery contract.

use std::{convert::Infallible, error::Error, future::Future};

use super::{
    Actor, AllowAll, ApplyFailure, ApplyPermit, ApplyResult, ApprovalId, ApprovalRecord, AttemptId,
    AttemptRecord, BeginAttempt, CommitReceipt, ControlFault, GrantId, GrantRecord,
    InteractionIdempotencyKey, LeaseClaim, LeaseRecord, LeaseRequest, NormalizedInput, ProposalId,
    ProposalRecord, ReceiptId, ReceiptRecord, ReconcileContext, Reconciliation, StoreInsert,
    Verification,
};

/// Asynchronous durable storage for the request, approval, and grant stages.
///
/// Hosts using async database drivers or transactional connections implement
/// this trait without pulling an async runtime into `boundary-core`.
pub trait AsyncAuthorityStore {
    /// Storage error.
    type Error: Error + Send + Sync + 'static;

    /// Inserts an immutable proposal by id.
    fn insert_proposal(
        &mut self,
        record: ProposalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ProposalRecord>, Self::Error>> + Send;

    /// Loads a proposal by id.
    fn proposal<'a>(
        &'a self,
        id: &'a ProposalId,
    ) -> impl Future<Output = Result<Option<ProposalRecord>, Self::Error>> + Send + 'a;

    /// Inserts an immutable approval by id.
    fn insert_approval(
        &mut self,
        record: ApprovalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ApprovalRecord>, Self::Error>> + Send;

    /// Loads an approval by id.
    fn approval<'a>(
        &'a self,
        id: &'a ApprovalId,
    ) -> impl Future<Output = Result<Option<ApprovalRecord>, Self::Error>> + Send + 'a;

    /// Inserts an immutable grant by id.
    fn insert_grant(
        &mut self,
        record: GrantRecord,
    ) -> impl Future<Output = Result<StoreInsert<GrantRecord>, Self::Error>> + Send;

    /// Loads a grant by id.
    fn grant<'a>(
        &'a self,
        id: &'a GrantId,
    ) -> impl Future<Output = Result<Option<GrantRecord>, Self::Error>> + Send + 'a;
}

/// Asynchronous durable journal for attempts, fenced leases, and receipts.
pub trait AsyncExecutionJournal {
    /// Journal error.
    type Error: Error + Send + Sync + 'static;

    /// Atomically creates an attempt by `(interaction, idempotency_key)`.
    fn begin_attempt(
        &mut self,
        attempt: AttemptRecord,
    ) -> impl Future<Output = Result<BeginAttempt, Self::Error>> + Send;

    /// Loads an attempt by id for explicit recovery.
    fn attempt<'a>(
        &'a self,
        attempt_id: &'a AttemptId,
    ) -> impl Future<Output = Result<Option<AttemptRecord>, Self::Error>> + Send + 'a;

    /// Atomically claims an unleased or expired attempt and allocates its next fence.
    fn claim_lease(
        &mut self,
        request: LeaseRequest,
    ) -> impl Future<Output = Result<LeaseClaim, Self::Error>> + Send;

    /// Loads the current receipt for an attempt.
    fn receipt<'a>(
        &'a self,
        attempt_id: &'a AttemptId,
    ) -> impl Future<Output = Result<Option<ReceiptRecord>, Self::Error>> + Send + 'a;

    /// Commits a receipt if the lease still owns the current fence.
    ///
    /// `expected` is `None` for the first receipt or the prior uncertain receipt
    /// id when reconciliation resolves it.
    fn commit_receipt<'a>(
        &'a mut self,
        expected: Option<&'a ReceiptId>,
        lease: &'a LeaseRecord,
        receipt: ReceiptRecord,
    ) -> impl Future<Output = Result<CommitReceipt, Self::Error>> + Send + 'a;
}

/// Asynchronous policy hooks evaluated independently at every control stage.
pub trait AsyncControlPolicy {
    /// Policy evaluation error or rejection.
    type Error: Error + Send + Sync + 'static;

    /// Evaluates a fully formed proposal before it is stored.
    fn request<'a>(
        &'a self,
        proposal: &'a ProposalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a;

    /// Evaluates an approval or denial before it is stored.
    fn approve<'a>(
        &'a self,
        proposal: &'a ProposalRecord,
        approval: &'a ApprovalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a;

    /// Evaluates a bounded grant before it is stored.
    fn grant<'a>(
        &'a self,
        proposal: &'a ProposalRecord,
        approval: &'a ApprovalRecord,
        grant: &'a GrantRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a;

    /// Evaluates an executor and idempotency key before an attempt is created.
    fn execute<'a>(
        &'a self,
        proposal: &'a ProposalRecord,
        grant: &'a GrantRecord,
        owner: &'a Actor,
        idempotency_key: &'a InteractionIdempotencyKey,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a;

    /// Evaluates recovery before an expired attempt lease is claimed.
    fn reconcile<'a>(
        &'a self,
        attempt: &'a AttemptRecord,
        previous: Option<&'a ReceiptRecord>,
        owner: &'a Actor,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a;
}

impl AsyncControlPolicy for AllowAll {
    type Error = Infallible;

    fn request<'a>(
        &'a self,
        _proposal: &'a ProposalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }

    fn approve<'a>(
        &'a self,
        _proposal: &'a ProposalRecord,
        _approval: &'a ApprovalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }

    fn grant<'a>(
        &'a self,
        _proposal: &'a ProposalRecord,
        _approval: &'a ApprovalRecord,
        _grant: &'a GrantRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }

    fn execute<'a>(
        &'a self,
        _proposal: &'a ProposalRecord,
        _grant: &'a GrantRecord,
        _owner: &'a Actor,
        _idempotency_key: &'a InteractionIdempotencyKey,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }

    fn reconcile<'a>(
        &'a self,
        _attempt: &'a AttemptRecord,
        _previous: Option<&'a ReceiptRecord>,
        _owner: &'a Actor,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
}

/// Asynchronous changing-interaction adapter used by [`super::AsyncControlledHandler`].
pub trait AsyncControlledEffect {
    /// Classified apply fault converted into a sanitized durable fault.
    type ApplyError: Into<ControlFault>;
    /// Verification fault converted into a sanitized durable fault.
    type VerifyError: Into<ControlFault>;
    /// Reconciliation fault converted into a sanitized durable fault.
    type ReconcileError: Into<ControlFault>;

    /// Applies the effect. The non-cloneable permit must reach the fenced mutation.
    fn apply<'a>(
        &'a mut self,
        input: &'a NormalizedInput,
        permit: ApplyPermit,
    ) -> impl Future<Output = Result<ApplyResult, ApplyFailure<Self::ApplyError>>> + Send + 'a;

    /// Independently verifies a reported applied result.
    fn verify<'a>(
        &'a mut self,
        input: &'a NormalizedInput,
        applied: &'a ApplyResult,
    ) -> impl Future<Output = Result<Verification, Self::VerifyError>> + Send + 'a;

    /// Classifies a previous attempt without applying it again.
    fn reconcile<'a>(
        &'a mut self,
        input: &'a NormalizedInput,
        context: ReconcileContext<'a>,
    ) -> impl Future<Output = Result<Reconciliation, Self::ReconcileError>> + Send + 'a;
}

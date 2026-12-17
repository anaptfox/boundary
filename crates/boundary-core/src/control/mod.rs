//! Durable control for effects whose completion may be uncertain.
//!
//! Control is intentionally independent of [`crate::Interaction`] and the native
//! runtime. A host installs it around a changing interaction without adding
//! synthetic interactions to the program or changing the program digest.

mod async_handler;
mod async_stores;
mod handler;
mod idempotency;
mod outcome;
mod portable_records;
mod receipt_chain;
mod revocation;
mod stores;
mod types;
mod validation;

#[cfg(feature = "test-util")]
mod test_util;

pub use async_handler::AsyncControlledHandler;
pub use async_stores::{
    AsyncAuthorityStore, AsyncControlPolicy, AsyncControlledEffect, AsyncExecutionJournal,
};
pub use handler::ControlledHandler;
pub use idempotency::{
    ControlRequestOptions, RequestIdempotencyTuple, is_valid_ascii_key, json_equals,
    resolve_request_idempotency_key, validate_preconditions, validate_request_idempotency_key,
    validate_revocation_key,
};
pub use portable_records::{
    CONTROL_PROPOSAL_DOMAIN, PortableControlEffect, PortableControlSubject, PortableProposal,
    PortableProposalWithoutDigest, PublicProposal,
};
pub use receipt_chain::{
    CONTROL_RECEIPT_DOMAIN, ChainableReceipt, PortableReceipt, ReceiptChainAnchor,
    verify_receipt_chain,
};
pub use revocation::{
    ControlRevocation, FallibleControlRevocation, FenceBound, NoRevocation, RevocationFence,
};
pub use stores::{
    AllowAll, ApplyFailure, ApplyResult, AuthorityStore, BeginAttempt, Clock, CommitReceipt,
    ControlPolicy, ControlledEffect, ExecutionJournal, IdKind, IdSource, LeaseClaim, LeaseRequest,
    PreconditionPhase, ReconcileContext, Reconciliation, StoreInsert, Verification,
};
pub use types::{
    Actor, ApplyPermit, ApprovalDecision, ApprovalId, ApprovalRecord, AttemptId, AttemptRecord,
    ClaimId, ControlError, ControlFault, ControlInteractionRef, ControlOutcome, DurationMillis,
    FenceToken, GrantId, GrantRecord, InputFingerprint, InteractionIdempotencyKey, LeaseId,
    LeaseRecord, NormalizedInput, ProposalId, ProposalRecord, ReceiptId, ReceiptOutcome,
    ReceiptRecord, Timestamp,
};

#[cfg(feature = "test-util")]
pub use test_util::{DeterministicIds, InMemoryControlStore, ManualClock, TestUtilError};

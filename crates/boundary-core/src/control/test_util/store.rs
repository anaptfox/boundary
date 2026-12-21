use std::collections::{HashMap, HashSet};

use super::TestUtilError;
use crate::control::outcome::store_error;
use crate::control::{
    ApprovalId, ApprovalRecord, AttemptId, AttemptRecord, AuthorityStore, BeginAttempt,
    CommitReceipt, ControlError, ControlInteractionRef, ExecutionJournal, FenceToken, GrantId,
    GrantRecord, InteractionIdempotencyKey, LeaseClaim, LeaseRecord, LeaseRequest, ProposalId,
    ProposalRecord, ReceiptChainAnchor, ReceiptId, ReceiptOutcome, ReceiptRecord,
    RequestIdempotencyTuple, StoreInsert,
};

/// Process-local implementation of both control persistence stores.
///
/// It preserves W5 request idempotency, permanent `notAppliedFence` tombstones,
/// interaction-scoped execute idempotency, live-lease exclusion, monotonic
/// fencing, receipt compare-and-swap, and optional terminal receipt hash-chaining.
#[derive(Default)]
pub struct InMemoryControlStore {
    proposals: HashMap<ProposalId, ProposalRecord>,
    idempotency_index: HashMap<RequestIdempotencyTuple, ProposalId>,
    not_applied_fences: HashSet<RequestIdempotencyTuple>,
    approvals: HashMap<ApprovalId, ApprovalRecord>,
    grants: HashMap<GrantId, GrantRecord>,
    attempts: HashMap<AttemptId, AttemptRecord>,
    keys: HashMap<(ControlInteractionRef, InteractionIdempotencyKey), AttemptId>,
    leases: HashMap<AttemptId, LeaseRecord>,
    receipts: HashMap<AttemptId, ReceiptRecord>,
    receipt_chaining: bool,
    chain_head_sequence: u64,
    chain_head_digest: Option<String>,
    terminal_receipt_chain: Vec<ReceiptRecord>,
}

impl InMemoryControlStore {
    /// Creates an in-memory store with terminal-only receipt hash-chaining enabled.
    #[must_use]
    pub fn with_receipt_chaining() -> Self {
        Self {
            receipt_chaining: true,
            ..Self::default()
        }
    }

    /// Enables terminal-only receipt hash-chaining on this store.
    pub fn enable_receipt_chaining(&mut self) {
        self.receipt_chaining = true;
    }

    /// Returns the number of proposals retained by the store.
    #[must_use]
    pub fn proposal_count(&self) -> usize {
        self.proposals.len()
    }

    /// Returns the number of idempotent attempts retained by the store.
    #[must_use]
    pub fn attempt_count(&self) -> usize {
        self.attempts.len()
    }

    /// Returns the number of current receipts retained by the store.
    #[must_use]
    pub fn receipt_count(&self) -> usize {
        self.receipts.len()
    }

    /// Returns the current lease for an attempt.
    #[must_use]
    pub fn lease_for(&self, attempt_id: &AttemptId) -> Option<&LeaseRecord> {
        self.leases.get(attempt_id)
    }

    /// Returns the current receipt for an attempt.
    #[must_use]
    pub fn receipt_for(&self, attempt_id: &AttemptId) -> Option<&ReceiptRecord> {
        self.receipts.get(attempt_id)
    }

    /// Returns whether the given W5 request idempotency tuple has a permanent tombstone.
    #[must_use]
    pub fn is_fenced(&self, tuple: &RequestIdempotencyTuple) -> bool {
        self.not_applied_fences.contains(tuple)
    }

    /// Returns the ordered slice of chained terminal (`Completed`) receipts.
    #[must_use]
    pub fn terminal_receipt_chain(&self) -> &[ReceiptRecord] {
        &self.terminal_receipt_chain
    }

    /// Returns the current external anchor for the terminal receipt chain head, if non-empty.
    #[must_use]
    pub fn chain_head(&self) -> Option<ReceiptChainAnchor> {
        self.chain_head_digest
            .as_ref()
            .map(|digest| ReceiptChainAnchor {
                expected_head_digest: digest.clone(),
                expected_head_sequence: self.chain_head_sequence,
            })
    }

    fn tuple_for_proposal(
        record: &ProposalRecord,
    ) -> Result<Option<RequestIdempotencyTuple>, TestUtilError> {
        let Some(key) = record.request_idempotency_key() else {
            return Ok(None);
        };
        Ok(Some(RequestIdempotencyTuple::new(
            record.requested_by().clone(),
            record.interaction().interaction_id(),
            key,
        )?))
    }

    fn record_fence_for_attempt(&mut self, attempt_id: &AttemptId) {
        if let Some(attempt) = self.attempts.get(attempt_id)
            && let Some(proposal) = self.proposals.get(attempt.proposal_id())
            && let Ok(Some(tuple)) = Self::tuple_for_proposal(proposal)
        {
            self.not_applied_fences.insert(tuple);
        }
    }
    fn insert_proposal_inner(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, TestUtilError> {
        let tuple = Self::tuple_for_proposal(&record)?;
        if let Some(tuple) = &tuple {
            if self.not_applied_fences.contains(tuple) {
                return Err(TestUtilError(
                    "request idempotency key is fenced".to_owned(),
                ));
            }
            if let Some(existing_id) = self.idempotency_index.get(tuple)
                && let Some(existing) = self.proposals.get(existing_id)
            {
                return Ok(StoreInsert::Existing(existing.clone()));
            }
        }
        if let Some(existing) = self.proposals.get(record.id()) {
            return Ok(StoreInsert::Existing(existing.clone()));
        }
        if let Some(tuple) = tuple {
            self.idempotency_index.insert(tuple, record.id().clone());
        }
        self.proposals.insert(record.id().clone(), record);
        Ok(StoreInsert::Inserted)
    }
}

impl AuthorityStore for InMemoryControlStore {
    type Error = TestUtilError;

    fn insert_proposal(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, Self::Error> {
        self.insert_proposal_inner(record)
    }

    fn proposal(&self, id: &ProposalId) -> Result<Option<ProposalRecord>, Self::Error> {
        Ok(self.proposals.get(id).cloned())
    }

    fn insert_approval(
        &mut self,
        record: ApprovalRecord,
    ) -> Result<StoreInsert<ApprovalRecord>, Self::Error> {
        if let Some(existing) = self.approvals.get(record.id()) {
            return Ok(StoreInsert::Existing(existing.clone()));
        }
        self.approvals.insert(record.id().clone(), record);
        Ok(StoreInsert::Inserted)
    }

    fn approval(&self, id: &ApprovalId) -> Result<Option<ApprovalRecord>, Self::Error> {
        Ok(self.approvals.get(id).cloned())
    }

    fn insert_grant(
        &mut self,
        record: GrantRecord,
    ) -> Result<StoreInsert<GrantRecord>, Self::Error> {
        if let Some(existing) = self.grants.get(record.id()) {
            return Ok(StoreInsert::Existing(existing.clone()));
        }
        self.grants.insert(record.id().clone(), record);
        Ok(StoreInsert::Inserted)
    }

    fn grant(&self, id: &GrantId) -> Result<Option<GrantRecord>, Self::Error> {
        Ok(self.grants.get(id).cloned())
    }

    fn proposal_by_idempotency_key(
        &self,
        tuple: &RequestIdempotencyTuple,
    ) -> Result<Option<ProposalRecord>, ControlError> {
        Ok(self
            .idempotency_index
            .get(tuple)
            .and_then(|id| self.proposals.get(id))
            .cloned())
    }

    fn insert_proposal_idempotent(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, ControlError> {
        self.insert_proposal_inner(record).map_err(store_error)
    }

    fn is_not_applied_fenced(&self, tuple: &RequestIdempotencyTuple) -> Result<bool, ControlError> {
        Ok(self.not_applied_fences.contains(tuple))
    }

    fn record_not_applied_fence(
        &mut self,
        tuple: RequestIdempotencyTuple,
    ) -> Result<(), ControlError> {
        self.not_applied_fences.insert(tuple);
        Ok(())
    }
}

impl ExecutionJournal for InMemoryControlStore {
    type Error = TestUtilError;

    fn begin_attempt(&mut self, attempt: AttemptRecord) -> Result<BeginAttempt, Self::Error> {
        let key = (
            attempt.interaction().clone(),
            attempt.idempotency_key().clone(),
        );
        if let Some(id) = self.keys.get(&key)
            && let Some(existing) = self.attempts.get(id)
        {
            return Ok(BeginAttempt::Existing(existing.clone()));
        }
        self.keys.insert(key, attempt.id().clone());
        self.attempts.insert(attempt.id().clone(), attempt.clone());
        Ok(BeginAttempt::Started(attempt))
    }

    fn attempt(&self, attempt_id: &AttemptId) -> Result<Option<AttemptRecord>, Self::Error> {
        Ok(self.attempts.get(attempt_id).cloned())
    }

    fn claim_lease(&mut self, request: LeaseRequest) -> Result<LeaseClaim, Self::Error> {
        if let Some(current) = self.leases.get(request.attempt_id())
            && current.expires_at() > request.now()
        {
            return Ok(LeaseClaim::Live(current.clone()));
        }
        let next = match self.leases.get(request.attempt_id()) {
            Some(current) => current
                .fence()
                .get()
                .checked_add(1)
                .ok_or_else(|| TestUtilError("fence overflow".to_owned()))?,
            None => 1,
        };
        let lease = LeaseRecord::new(
            request.lease_id().clone(),
            request.attempt_id().clone(),
            request.claim_id().clone(),
            request.owner().clone(),
            request.now(),
            request.expires_at(),
            FenceToken::new(next)?,
        )?;
        self.leases
            .insert(request.attempt_id().clone(), lease.clone());
        Ok(LeaseClaim::Acquired(lease))
    }

    fn receipt(&self, attempt_id: &AttemptId) -> Result<Option<ReceiptRecord>, Self::Error> {
        Ok(self.receipts.get(attempt_id).cloned())
    }

    fn commit_receipt(
        &mut self,
        expected: Option<&ReceiptId>,
        lease: &LeaseRecord,
        mut receipt: ReceiptRecord,
    ) -> Result<CommitReceipt, Self::Error> {
        if receipt.attempt_id() != lease.attempt_id() || receipt.fence() != lease.fence() {
            return Err(TestUtilError(
                "receipt does not match lease fence".to_owned(),
            ));
        }
        if self.leases.get(lease.attempt_id()) != Some(lease) {
            return Ok(CommitReceipt::LeaseLost);
        }
        let can_commit = match self.receipts.get(lease.attempt_id()) {
            None if expected.is_none() => true,
            Some(current)
                if expected == Some(current.id())
                    && matches!(current.outcome(), ReceiptOutcome::Uncertain { .. }) =>
            {
                true
            }
            Some(current) => return Ok(CommitReceipt::Existing(current.clone())),
            None => return Ok(CommitReceipt::LeaseLost),
        };
        if can_commit {
            if self.receipt_chaining
                && matches!(receipt.outcome(), ReceiptOutcome::Completed { .. })
            {
                let sequence = self
                    .chain_head_sequence
                    .checked_add(1)
                    .ok_or_else(|| TestUtilError("receipt chain sequence overflow".to_owned()))?;
                let prev = if sequence == 1 {
                    None
                } else {
                    self.chain_head_digest.clone()
                };
                receipt.assign_chain_link(sequence, prev)?;
                self.chain_head_sequence = sequence;
                self.chain_head_digest = receipt.receipt_digest().map(str::to_owned);
                self.terminal_receipt_chain.push(receipt.clone());
            }
            if matches!(receipt.outcome(), ReceiptOutcome::NotApplied { .. }) {
                self.record_fence_for_attempt(lease.attempt_id());
            }
            self.receipts
                .insert(lease.attempt_id().clone(), receipt.clone());
            return Ok(CommitReceipt::Committed(receipt));
        }
        Ok(CommitReceipt::LeaseLost)
    }

    fn attempt_by_key(
        &self,
        interaction: &ControlInteractionRef,
        idempotency_key: &InteractionIdempotencyKey,
    ) -> Result<Option<AttemptRecord>, ControlError> {
        let key = (interaction.clone(), idempotency_key.clone());
        Ok(self
            .keys
            .get(&key)
            .and_then(|id| self.attempts.get(id))
            .cloned())
    }

    fn in_flight_attempts_for_revocation_key(
        &self,
        revocation_key: &str,
    ) -> Result<Vec<AttemptId>, ControlError> {
        let mut ids: Vec<AttemptId> = self
            .attempts
            .values()
            .filter(|attempt| attempt.revocation_key() == Some(revocation_key))
            .filter(|attempt| {
                !matches!(
                    self.receipts.get(attempt.id()).map(ReceiptRecord::outcome),
                    Some(ReceiptOutcome::Completed { .. } | ReceiptOutcome::NotApplied { .. })
                )
            })
            .map(|attempt| attempt.id().clone())
            .collect();
        ids.sort();
        Ok(ids)
    }
}

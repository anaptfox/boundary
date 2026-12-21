use super::ControlledHandler;
use crate::control::outcome::{
    journal_uncertain, live_uncertain, map_verification, policy_error, store_error,
};
use crate::control::revocation::{ControlRevocation, eval_is_revoked};
use crate::control::validation::{
    validate_acquired_lease, validate_attempt, validate_attempt_against_grant,
    validate_grant_chain_live, validate_grant_chain_structural, validate_live_lease,
    validate_receipt, validate_reconcile_attempt,
};
use crate::control::{
    Actor, ApplyFailure, ApplyPermit, ApplyResult, AttemptId, AttemptRecord, AuthorityStore,
    BeginAttempt, ClaimId, Clock, CommitReceipt, ControlError, ControlFault, ControlOutcome,
    ControlPolicy, ControlledEffect, DurationMillis, ExecutionJournal, GrantId, IdKind, IdSource,
    InteractionIdempotencyKey, LeaseClaim, LeaseId, LeaseRecord, LeaseRequest, NormalizedInput,
    PreconditionPhase, ProposalRecord, ReceiptId, ReceiptOutcome, ReceiptRecord, ReconcileContext,
    Reconciliation, RequestIdempotencyTuple, Timestamp,
};

struct Claimed {
    attempt: AttemptRecord,
    input: NormalizedInput,
    lease: LeaseRecord,
}

impl<S, C, I, P, R> ControlledHandler<S, C, I, P, R>
where
    S: AuthorityStore + ExecutionJournal,
    C: Clock,
    I: IdSource,
    P: ControlPolicy,
    R: ControlRevocation,
{
    /// Starts or resumes one idempotent execution.
    ///
    /// A newly created attempt may call `apply` once. An existing attempt is
    /// routed to reconciliation (bypassing `is_revoked`, `check_precondition`,
    /// and `policy.preflight`) and can never receive an [`ApplyPermit`].
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] before apply for invalid authority, revocation,
    /// precondition failure, or host failures. Post-apply uncertainty is
    /// returned as [`ControlOutcome`].
    pub fn execute<E>(
        &mut self,
        grant_id: &GrantId,
        idempotency_key: InteractionIdempotencyKey,
        owner: Actor,
        lease_lifetime: DurationMillis,
        effect: &mut E,
    ) -> Result<ControlOutcome, ControlError>
    where
        E: ControlledEffect,
    {
        let now = self.now()?;
        let grant = self.load_grant(grant_id)?;
        let approval = self.load_approval(grant.approval_id())?;
        let proposal = self.load_proposal(grant.proposal_id())?;
        validate_grant_chain_structural(&self.interaction, &proposal, &approval, &grant)?;

        if let Some(existing) = self
            .store
            .attempt_by_key(&self.interaction, &idempotency_key)?
        {
            validate_attempt_against_grant(&existing, &grant, &idempotency_key)?;
            return self.recover(
                existing,
                proposal.input().clone(),
                owner,
                now,
                lease_lifetime,
                effect,
            );
        }

        validate_grant_chain_live(&proposal, &approval, &grant, now)?;
        self.check_revoked(proposal.revocation_key())?;
        self.policy
            .execute(&proposal, &grant, &owner, &idempotency_key)
            .map_err(policy_error)?;
        if let Some(preconditions) = proposal.preconditions()
            && !effect.check_precondition(
                proposal.input(),
                preconditions,
                PreconditionPhase::Execute,
            )?
        {
            return Err(ControlError::PreconditionFailed(
                "precondition failed at execute preflight",
            ));
        }
        self.policy
            .preflight(&proposal, &grant)
            .map_err(policy_error)?;
        let attempt_now = self.now()?;
        validate_grant_chain_live(&proposal, &approval, &grant, attempt_now)?;
        self.check_revoked(proposal.revocation_key())?;

        let candidate = AttemptRecord::new_with_revocation(
            AttemptId::new(self.next_id(IdKind::Attempt)?)?,
            idempotency_key,
            &grant,
            attempt_now,
            proposal.revocation_key().map(str::to_owned),
        )?;
        match self
            .store
            .begin_attempt(candidate.clone())
            .map_err(store_error)?
        {
            BeginAttempt::Started(attempt) => self.execute_started_attempt(
                attempt,
                &candidate,
                &proposal,
                owner,
                attempt_now,
                lease_lifetime,
                effect,
            ),
            BeginAttempt::Existing(attempt) => {
                validate_attempt(&attempt, &candidate)?;
                self.recover(
                    attempt,
                    proposal.input().clone(),
                    owner,
                    attempt_now,
                    lease_lifetime,
                    effect,
                )
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_started_attempt<E: ControlledEffect>(
        &mut self,
        attempt: AttemptRecord,
        candidate: &AttemptRecord,
        proposal: &ProposalRecord,
        owner: Actor,
        attempt_now: Timestamp,
        lease_lifetime: DurationMillis,
        effect: &mut E,
    ) -> Result<ControlOutcome, ControlError> {
        validate_attempt(&attempt, candidate)?;
        self.revocation
            .on_attempt_started(attempt.id(), proposal.revocation_key());
        let receipt_id = ReceiptId::new(self.next_id(IdKind::Receipt)?)?;
        let attempt_id = attempt.id().clone();
        let claimed = match self.claim(
            attempt,
            proposal.input().clone(),
            owner,
            attempt_now,
            lease_lifetime,
        ) {
            Ok(claimed) => claimed,
            Err(ControlError::Conflict("live executor")) => {
                return Ok(live_uncertain(attempt_id, None));
            }
            Err(error) => return Err(error),
        };
        if !self
            .now()
            .is_ok_and(|boundary_now| boundary_now < claimed.lease.expires_at())
        {
            return Ok(journal_uncertain(claimed.attempt.id().clone()));
        }
        if eval_is_revoked(&self.revocation, proposal.revocation_key()) {
            let outcome = ReceiptOutcome::NotApplied {
                fault: ControlFault::internal("revoked", "authority root revoked before apply"),
            };
            return self.commit(&claimed, receipt_id, outcome, attempt_now, false, None);
        }
        self.apply_new(&claimed, receipt_id, attempt_now, effect)
    }

    /// Explicitly recovers an attempt, including after its grant has expired.
    ///
    /// Recovery can classify and verify prior work but has no path to `apply`.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when the attempt or its pinned input is absent
    /// or mismatched, or when a pre-recovery host stage fails.
    pub fn reconcile<E>(
        &mut self,
        attempt_id: &AttemptId,
        owner: Actor,
        lease_lifetime: DurationMillis,
        effect: &mut E,
    ) -> Result<ControlOutcome, ControlError>
    where
        E: ControlledEffect,
    {
        let now = self.now()?;
        let attempt = self
            .store
            .attempt(attempt_id)
            .map_err(store_error)?
            .ok_or(ControlError::NotFound("attempt"))?;
        let proposal = self.load_proposal(attempt.proposal_id())?;
        validate_reconcile_attempt(&self.interaction, &attempt, &proposal)?;
        self.recover(
            attempt,
            proposal.input().clone(),
            owner,
            now,
            lease_lifetime,
            effect,
        )
    }

    fn apply_new<E>(
        &mut self,
        claimed: &Claimed,
        receipt_id: ReceiptId,
        now: Timestamp,
        effect: &mut E,
    ) -> Result<ControlOutcome, ControlError>
    where
        E: ControlledEffect,
    {
        let outcome = match effect.apply(&claimed.input, ApplyPermit::from_lease(&claimed.lease)) {
            Ok(applied) => Self::verify(effect, &claimed.input, &applied),
            Err(ApplyFailure::NotApplied(error)) => ReceiptOutcome::NotApplied {
                fault: error.into(),
            },
            Err(ApplyFailure::Uncertain(error)) => ReceiptOutcome::Uncertain {
                fault: error.into(),
            },
        };
        self.commit(claimed, receipt_id, outcome, now, false, None)
    }

    fn recover<E>(
        &mut self,
        attempt: AttemptRecord,
        input: NormalizedInput,
        owner: Actor,
        now: Timestamp,
        lease_lifetime: DurationMillis,
        effect: &mut E,
    ) -> Result<ControlOutcome, ControlError>
    where
        E: ControlledEffect,
    {
        let previous = self.store.receipt(attempt.id()).map_err(store_error)?;
        if let Some(receipt) = &previous {
            validate_receipt(receipt, &attempt)?;
            if matches!(receipt.outcome(), ReceiptOutcome::NotApplied { .. }) {
                self.ensure_not_applied_fence(&attempt)?;
            }
            if !matches!(receipt.outcome(), ReceiptOutcome::Uncertain { .. }) {
                return ControlOutcome::from_receipt(receipt.clone());
            }
        }
        self.policy
            .reconcile(&attempt, previous.as_ref(), &owner)
            .map_err(policy_error)?;
        let receipt_id = ReceiptId::new(self.next_id(IdKind::Receipt)?)?;
        let attempt_id = attempt.id().clone();
        let claimed = match self.claim(attempt, input, owner, now, lease_lifetime) {
            Ok(claimed) => claimed,
            Err(ControlError::Conflict("live executor")) => {
                return Ok(live_uncertain(attempt_id, previous));
            }
            Err(error) => return Err(error),
        };
        let result = effect.reconcile(
            &claimed.input,
            ReconcileContext::new(&claimed.attempt, previous.as_ref(), now),
        );
        let outcome = match result {
            Ok(Reconciliation::Applied(applied)) => Self::verify(effect, &claimed.input, &applied),
            Ok(Reconciliation::NotApplied(fault)) => ReceiptOutcome::NotApplied { fault },
            Ok(Reconciliation::Uncertain(fault)) => ReceiptOutcome::Uncertain { fault },
            Err(error) => ReceiptOutcome::Uncertain {
                fault: error.into(),
            },
        };
        let expected = previous.as_ref().map(ReceiptRecord::id);
        self.commit(&claimed, receipt_id, outcome, now, true, expected)
    }

    fn verify<E>(effect: &mut E, input: &NormalizedInput, applied: &ApplyResult) -> ReceiptOutcome
    where
        E: ControlledEffect,
    {
        map_verification(effect.verify(input, applied), applied)
    }

    fn commit(
        &mut self,
        claimed: &Claimed,
        receipt_id: ReceiptId,
        outcome: ReceiptOutcome,
        now: Timestamp,
        reconciled: bool,
        expected: Option<&ReceiptId>,
    ) -> Result<ControlOutcome, ControlError> {
        let receipt = ReceiptRecord::new(
            receipt_id,
            &claimed.attempt,
            outcome,
            &claimed.lease,
            now,
            reconciled,
        )?;
        match self.store.commit_receipt(expected, &claimed.lease, receipt) {
            Ok(CommitReceipt::Committed(record)) => {
                validate_receipt(&record, &claimed.attempt)?;
                if matches!(record.outcome(), ReceiptOutcome::NotApplied { .. }) {
                    self.ensure_not_applied_fence(&claimed.attempt)?;
                    self.revocation.on_attempt_settled(claimed.attempt.id());
                } else if matches!(record.outcome(), ReceiptOutcome::Completed { .. }) {
                    self.revocation.on_attempt_settled(claimed.attempt.id());
                }
                ControlOutcome::from_receipt(record)
            }
            Ok(CommitReceipt::Existing(record)) => {
                validate_receipt(&record, &claimed.attempt)?;
                if matches!(record.outcome(), ReceiptOutcome::NotApplied { .. }) {
                    self.ensure_not_applied_fence(&claimed.attempt)?;
                }
                ControlOutcome::from_receipt(record)
            }
            Ok(CommitReceipt::LeaseLost) | Err(_) => {
                Ok(journal_uncertain(claimed.attempt.id().clone()))
            }
        }
    }

    fn ensure_not_applied_fence(&mut self, attempt: &AttemptRecord) -> Result<(), ControlError> {
        let proposal = self.load_proposal(attempt.proposal_id())?;
        if let Some(key) = proposal.request_idempotency_key() {
            let tuple = RequestIdempotencyTuple::new(
                proposal.requested_by().clone(),
                proposal.interaction().interaction_id(),
                key,
            )?;
            self.store.record_not_applied_fence(tuple)?;
        }
        Ok(())
    }

    fn claim(
        &mut self,
        attempt: AttemptRecord,
        input: NormalizedInput,
        owner: Actor,
        now: Timestamp,
        lifetime: DurationMillis,
    ) -> Result<Claimed, ControlError> {
        let request = LeaseRequest::new(
            attempt.id().clone(),
            LeaseId::new(self.next_id(IdKind::Lease)?)?,
            ClaimId::new(self.next_id(IdKind::Claim)?)?,
            owner,
            now,
            now.checked_add(lifetime)?,
        );
        match self
            .store
            .claim_lease(request.clone())
            .map_err(store_error)?
        {
            LeaseClaim::Acquired(lease) => {
                validate_acquired_lease(&lease, &request)?;
                Ok(Claimed {
                    attempt,
                    input,
                    lease,
                })
            }
            LeaseClaim::Live(lease) => Err(validate_live_lease(&lease, attempt.id(), now)),
        }
    }
}

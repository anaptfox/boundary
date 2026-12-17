use super::ControlledHandler;
use crate::control::outcome::{
    journal_uncertain, live_uncertain, map_verification, policy_error, store_error,
};
use crate::control::validation::{
    validate_acquired_lease, validate_attempt, validate_live_lease, validate_receipt,
    validate_reconcile_attempt,
};
use crate::control::{
    Actor, ApplyFailure, ApplyPermit, ApplyResult, AttemptId, AttemptRecord, AuthorityStore,
    BeginAttempt, ClaimId, Clock, CommitReceipt, ControlError, ControlOutcome, ControlPolicy,
    ControlledEffect, DurationMillis, ExecutionJournal, GrantId, IdKind, IdSource,
    InteractionIdempotencyKey, LeaseClaim, LeaseId, LeaseRecord, LeaseRequest, NormalizedInput,
    ReceiptId, ReceiptOutcome, ReceiptRecord, ReconcileContext, Reconciliation, Timestamp,
};

struct Claimed {
    attempt: AttemptRecord,
    input: NormalizedInput,
    lease: LeaseRecord,
}

impl<S, C, I, P> ControlledHandler<S, C, I, P>
where
    S: AuthorityStore + ExecutionJournal,
    C: Clock,
    I: IdSource,
    P: ControlPolicy,
{
    /// Starts or resumes one idempotent execution.
    ///
    /// A newly created attempt may call `apply` once. An existing attempt is
    /// routed to reconciliation and can never receive an [`ApplyPermit`].
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] before apply for invalid authority or host
    /// failures. Post-apply uncertainty is returned as [`ControlOutcome`].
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
        let authorized = self.load_authorized(grant_id, now)?;
        self.policy
            .execute(
                &authorized.proposal,
                &authorized.grant,
                &owner,
                &idempotency_key,
            )
            .map_err(policy_error)?;
        let candidate = AttemptRecord::new(
            AttemptId::new(self.next_id(IdKind::Attempt)?)?,
            idempotency_key,
            &authorized.grant,
            now,
        )?;
        match self
            .store
            .begin_attempt(candidate.clone())
            .map_err(store_error)?
        {
            BeginAttempt::Started(attempt) => {
                validate_attempt(&attempt, &candidate)?;
                let receipt_id = ReceiptId::new(self.next_id(IdKind::Receipt)?)?;
                let attempt_id = attempt.id().clone();
                let claimed = match self.claim(
                    attempt,
                    authorized.proposal.input().clone(),
                    owner,
                    now,
                    lease_lifetime,
                ) {
                    Ok(claimed) => claimed,
                    Err(ControlError::Conflict("live executor")) => {
                        return Ok(live_uncertain(attempt_id, None));
                    }
                    Err(error) => return Err(error),
                };
                self.apply_new(&claimed, receipt_id, now, effect)
            }
            BeginAttempt::Existing(attempt) => {
                validate_attempt(&attempt, &candidate)?;
                self.recover(
                    attempt,
                    authorized.proposal.input().clone(),
                    owner,
                    now,
                    lease_lifetime,
                    effect,
                )
            }
        }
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
            Ok(CommitReceipt::Committed(record) | CommitReceipt::Existing(record)) => {
                validate_receipt(&record, &claimed.attempt)?;
                ControlOutcome::from_receipt(record)
            }
            Ok(CommitReceipt::LeaseLost) | Err(_) => {
                Ok(journal_uncertain(claimed.attempt.id().clone()))
            }
        }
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

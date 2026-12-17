#![doc = "Conformance tests for feature-gated control host utilities."]
#![cfg(feature = "test-util")]

use std::{error::Error, future::Future};

use boundary_core::control::{
    Actor, AllowAll, ApplyFailure, ApplyPermit, ApplyResult, ApprovalDecision, ApprovalId,
    ApprovalRecord, AsyncAuthorityStore, AsyncControlledEffect, AsyncControlledHandler,
    AsyncExecutionJournal, AttemptId, AttemptRecord, BeginAttempt, Clock, CommitReceipt,
    ControlError, ControlFault, ControlInteractionRef, ControlOutcome, ControlledHandler,
    DeterministicIds, DurationMillis, GrantId, GrantRecord, IdKind, IdSource, InMemoryControlStore,
    InteractionIdempotencyKey, LeaseClaim, LeaseRecord, LeaseRequest, ManualClock, NormalizedInput,
    ProposalId, ProposalRecord, ReceiptId, ReceiptRecord, ReconcileContext, Reconciliation,
    RequestIdempotencyTuple, StoreInsert, Verification,
};
use futures::executor::block_on;

#[test]
fn manual_clock_advances_atomically() -> Result<(), Box<dyn Error>> {
    let clock = ManualClock::new(1_000);
    let now = clock.advance(DurationMillis::new(25)?)?;

    assert_eq!(now.as_millis(), 1_025);
    assert_eq!(clock.now()?.as_millis(), 1_025);
    Ok(())
}

#[test]
fn deterministic_ids_and_empty_store_are_example_ready() -> Result<(), Box<dyn Error>> {
    let mut ids = DeterministicIds::new("example")?;
    assert_eq!(ids.next_id(IdKind::Proposal)?, "example-Proposal-1");
    assert_eq!(ids.next_id(IdKind::Attempt)?, "example-Attempt-2");

    let store = InMemoryControlStore::default();
    assert_eq!(store.attempt_count(), 0);
    assert_eq!(store.receipt_count(), 0);
    Ok(())
}

struct BorrowedStore<'a>(&'a mut InMemoryControlStore);

impl AsyncAuthorityStore for BorrowedStore<'_> {
    type Error = boundary_core::control::TestUtilError;

    fn insert_proposal(
        &mut self,
        record: ProposalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ProposalRecord>, Self::Error>> + Send {
        self.0.insert_proposal(record)
    }

    fn proposal<'a>(
        &'a self,
        id: &'a ProposalId,
    ) -> impl Future<Output = Result<Option<ProposalRecord>, Self::Error>> + Send + 'a {
        self.0.proposal(id)
    }

    fn insert_approval(
        &mut self,
        record: ApprovalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ApprovalRecord>, Self::Error>> + Send {
        self.0.insert_approval(record)
    }

    fn approval<'a>(
        &'a self,
        id: &'a ApprovalId,
    ) -> impl Future<Output = Result<Option<ApprovalRecord>, Self::Error>> + Send + 'a {
        self.0.approval(id)
    }

    fn insert_grant(
        &mut self,
        record: GrantRecord,
    ) -> impl Future<Output = Result<StoreInsert<GrantRecord>, Self::Error>> + Send {
        self.0.insert_grant(record)
    }

    fn grant<'a>(
        &'a self,
        id: &'a GrantId,
    ) -> impl Future<Output = Result<Option<GrantRecord>, Self::Error>> + Send + 'a {
        self.0.grant(id)
    }

    fn proposal_by_idempotency_key<'a>(
        &'a self,
        tuple: &'a RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<Option<ProposalRecord>, ControlError>> + Send + 'a {
        AsyncAuthorityStore::proposal_by_idempotency_key(self.0, tuple)
    }

    fn insert_proposal_idempotent(
        &mut self,
        record: ProposalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ProposalRecord>, ControlError>> + Send {
        AsyncAuthorityStore::insert_proposal_idempotent(self.0, record)
    }

    fn is_not_applied_fenced<'a>(
        &'a self,
        tuple: &'a RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<bool, ControlError>> + Send + 'a {
        AsyncAuthorityStore::is_not_applied_fenced(self.0, tuple)
    }

    fn record_not_applied_fence(
        &mut self,
        tuple: RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<(), ControlError>> + Send {
        AsyncAuthorityStore::record_not_applied_fence(self.0, tuple)
    }
}

impl AsyncExecutionJournal for BorrowedStore<'_> {
    type Error = boundary_core::control::TestUtilError;

    fn begin_attempt(
        &mut self,
        attempt: AttemptRecord,
    ) -> impl Future<Output = Result<BeginAttempt, Self::Error>> + Send {
        self.0.begin_attempt(attempt)
    }

    fn attempt<'a>(
        &'a self,
        attempt_id: &'a AttemptId,
    ) -> impl Future<Output = Result<Option<AttemptRecord>, Self::Error>> + Send + 'a {
        self.0.attempt(attempt_id)
    }

    fn claim_lease(
        &mut self,
        request: LeaseRequest,
    ) -> impl Future<Output = Result<LeaseClaim, Self::Error>> + Send {
        self.0.claim_lease(request)
    }

    fn receipt<'a>(
        &'a self,
        attempt_id: &'a AttemptId,
    ) -> impl Future<Output = Result<Option<ReceiptRecord>, Self::Error>> + Send + 'a {
        self.0.receipt(attempt_id)
    }

    fn commit_receipt<'a>(
        &'a mut self,
        expected: Option<&'a ReceiptId>,
        lease: &'a LeaseRecord,
        receipt: ReceiptRecord,
    ) -> impl Future<Output = Result<CommitReceipt, Self::Error>> + Send + 'a {
        self.0.commit_receipt(expected, lease, receipt)
    }

    fn attempt_by_key<'a>(
        &'a self,
        interaction: &'a ControlInteractionRef,
        idempotency_key: &'a InteractionIdempotencyKey,
    ) -> impl Future<Output = Result<Option<AttemptRecord>, ControlError>> + Send + 'a {
        AsyncExecutionJournal::attempt_by_key(self.0, interaction, idempotency_key)
    }

    fn in_flight_attempts_for_revocation_key<'a>(
        &'a self,
        revocation_key: &'a str,
    ) -> impl Future<Output = Result<Vec<AttemptId>, ControlError>> + Send + 'a {
        AsyncExecutionJournal::in_flight_attempts_for_revocation_key(self.0, revocation_key)
    }
}

struct AsyncScriptedEffect {
    apply_calls: usize,
    reconcile_calls: usize,
    seen_fences: Vec<u64>,
    uncertain_on_apply: bool,
    verified_applied: bool,
}

impl AsyncControlledEffect for AsyncScriptedEffect {
    type ApplyError = ControlFault;
    type VerifyError = ControlFault;
    type ReconcileError = ControlFault;

    fn apply<'a>(
        &'a mut self,
        _input: &'a NormalizedInput,
        permit: ApplyPermit,
    ) -> impl Future<Output = Result<ApplyResult, ApplyFailure<Self::ApplyError>>> + Send + 'a {
        self.apply_calls += 1;
        self.seen_fences.push(permit.fence().get());
        let outcome = if self.uncertain_on_apply {
            self.verified_applied = true;
            match ControlFault::new("tx.uncertain", "connection reset after commit") {
                Ok(fault) => Err(ApplyFailure::Uncertain(fault)),
                Err(_) => unreachable!(),
            }
        } else {
            self.verified_applied = true;
            match ApplyResult::new(b"{\"resolved\":true}".to_vec(), b"pg-tx".to_vec()) {
                Ok(result) => Ok(result),
                Err(_) => unreachable!(),
            }
        };
        std::future::ready(outcome)
    }

    fn verify<'a>(
        &'a mut self,
        _input: &'a NormalizedInput,
        _applied: &'a ApplyResult,
    ) -> impl Future<Output = Result<Verification, Self::VerifyError>> + Send + 'a {
        let verified = if self.verified_applied {
            Ok(Verification::Completed)
        } else {
            Ok(Verification::Uncertain(
                ControlFault::new("verify.missing", "row not observed")
                    .unwrap_or_else(|_| unreachable!()),
            ))
        };
        std::future::ready(verified)
    }

    fn reconcile<'a>(
        &'a mut self,
        _input: &'a NormalizedInput,
        _context: ReconcileContext<'a>,
    ) -> impl Future<Output = Result<Reconciliation, Self::ReconcileError>> + Send + 'a {
        self.reconcile_calls += 1;
        let result = if self.verified_applied {
            match ApplyResult::new(b"{\"resolved\":true}".to_vec(), b"reconciled".to_vec()) {
                Ok(applied) => Ok(Reconciliation::Applied(applied)),
                Err(_) => unreachable!(),
            }
        } else {
            match ControlFault::new("reconcile.uncertain", "still unknown") {
                Ok(fault) => Ok(Reconciliation::Uncertain(fault)),
                Err(_) => unreachable!(),
            }
        };
        std::future::ready(result)
    }
}

#[test]
fn async_handler_request_with_id_supports_borrowed_tx_stores() -> Result<(), Box<dyn Error>> {
    block_on(async {
        let interaction = ControlInteractionRef::new("specs.resolveField", "sha256:abc")?;
        let clock = ManualClock::new(10_000);
        let mut backing_store = InMemoryControlStore::default();
        let ids = DeterministicIds::new("async-tx")?;

        let input_a = NormalizedInput::new("application/json", b"{\"slug\":\"alpha\"}".to_vec())?;
        let input_b = NormalizedInput::new("application/json", b"{\"slug\":\"beta\"}".to_vec())?;
        let fixed_id = ProposalId::new("conflict:spec-1:slug:v1")?;

        // Borrowed store simulates wrapping a short-lived &mut Transaction<'_> per operation.
        let mut tx_handler = AsyncControlledHandler::new(
            interaction,
            BorrowedStore(&mut backing_store),
            clock,
            ids,
            AllowAll,
        );
        let first = tx_handler
            .request_with_id(
                fixed_id.clone(),
                input_a.clone(),
                Actor::new("projector")?,
                DurationMillis::new(60_000)?,
            )
            .await?;
        let repeat = tx_handler
            .request_with_id(
                fixed_id.clone(),
                input_a,
                Actor::new("projector")?,
                DurationMillis::new(60_000)?,
            )
            .await?;
        assert_eq!(repeat, first);

        // Reusing the same id with a different input MUST conflict (Value 2 / Value 7).
        let mismatch = tx_handler
            .request_with_id(
                fixed_id,
                input_b,
                Actor::new("projector")?,
                DurationMillis::new(60_000)?,
            )
            .await;
        assert!(matches!(mismatch, Err(ControlError::Conflict(_))));
        Ok(())
    })
}

#[test]
fn async_handler_execute_and_reconcile_preserve_uncertainty() -> Result<(), Box<dyn Error>> {
    block_on(async {
        let interaction = ControlInteractionRef::new("specs.resolveField", "sha256:abc")?;
        let clock = ManualClock::new(10_000);
        let mut handler = AsyncControlledHandler::new(
            interaction,
            InMemoryControlStore::default(),
            clock.clone(),
            DeterministicIds::new("async")?,
            AllowAll,
        );
        let input = NormalizedInput::new("application/json", b"{\"slug\":\"alpha\"}".to_vec())?;
        let proposal = handler
            .request(
                input,
                Actor::new("projector")?,
                DurationMillis::new(60_000)?,
            )
            .await?;
        let approval = handler
            .approve(
                proposal.id(),
                ApprovalDecision::Approved,
                Actor::new("reviewer")?,
                DurationMillis::new(30_000)?,
            )
            .await?;
        let grant = handler
            .grant(
                approval.id(),
                Actor::new("grantor")?,
                DurationMillis::new(20_000)?,
            )
            .await?;

        // First execute ends Uncertain (e.g. TCP drop after PG COMMIT).
        let mut effect = AsyncScriptedEffect {
            apply_calls: 0,
            reconcile_calls: 0,
            seen_fences: Vec::new(),
            uncertain_on_apply: true,
            verified_applied: false,
        };
        let key = InteractionIdempotencyKey::new("resolve:spec-1:slug")?;
        let first_outcome = handler
            .execute(
                grant.id(),
                key.clone(),
                Actor::new("worker-1")?,
                DurationMillis::new(5_000)?,
                &mut effect,
            )
            .await?;
        let attempt_id = match first_outcome {
            ControlOutcome::Uncertain { attempt_id, .. } => attempt_id,
            other => return Err(format!("expected uncertain, got {other:?}").into()),
        };
        assert_eq!(effect.apply_calls, 1);
        assert_eq!(effect.seen_fences, vec![1]);

        // Re-running while lease is live stays Uncertain without re-applying.
        let live_outcome = handler
            .execute(
                grant.id(),
                key,
                Actor::new("worker-2")?,
                DurationMillis::new(5_000)?,
                &mut effect,
            )
            .await?;
        assert!(matches!(live_outcome, ControlOutcome::Uncertain { .. }));
        assert_eq!(effect.apply_calls, 1);
        assert_eq!(effect.reconcile_calls, 0);

        // Advance past grant & lease expiry: reconcile resolves to Completed without calling apply again.
        clock.advance(DurationMillis::new(25_000)?)?;
        let reconciled = handler
            .reconcile(
                &attempt_id,
                Actor::new("reconciler")?,
                DurationMillis::new(5_000)?,
                &mut effect,
            )
            .await?;
        assert!(matches!(reconciled, ControlOutcome::Completed(receipt) if receipt.reconciled()));
        assert_eq!(effect.apply_calls, 1);
        assert_eq!(effect.reconcile_calls, 1);
        Ok(())
    })
}

#[test]
fn sync_handler_request_with_id_enforces_exact_match() -> Result<(), Box<dyn Error>> {
    let interaction = ControlInteractionRef::new("specs.resolveField", "sha256:def")?;
    let mut handler = ControlledHandler::new(
        interaction,
        InMemoryControlStore::default(),
        ManualClock::new(1_000),
        DeterministicIds::new("sync")?,
        AllowAll,
    );
    let pid = ProposalId::new("conflict:sync:1")?;
    let input = NormalizedInput::new("application/json", b"{\"v\":1}".to_vec())?;
    let other = NormalizedInput::new("application/json", b"{\"v\":2}".to_vec())?;

    let first = handler.request_with_id(
        pid.clone(),
        input.clone(),
        Actor::new("projector")?,
        DurationMillis::new(10_000)?,
    )?;
    let same = handler.request_with_id(
        pid.clone(),
        input,
        Actor::new("projector")?,
        DurationMillis::new(10_000)?,
    )?;
    assert_eq!(same, first);
    assert!(matches!(
        handler.request_with_id(
            pid,
            other,
            Actor::new("projector")?,
            DurationMillis::new(10_000)?,
        ),
        Err(ControlError::Conflict(_))
    ));
    Ok(())
}

// Synchronous fixture handlers retain the async authoring form used by hosts.
#![allow(unknown_lints, clippy::unused_async_trait_impl, clippy::too_many_lines)]

//! Cross-language conformance tests for W4 (3-tier revocation & `FenceBound`),
//! W5 (request idempotency & notAppliedFence), W6 (host-owned preconditions),
//! terminal-only receipt hash-chaining, and Handoff requestMeta / 409 fault causes.

use std::{
    collections::{BTreeMap, HashMap},
    error::Error,
    future::Future,
    pin::pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::{Context as TaskContext, Poll},
};

use boundary_core::{
    ChangeFootprint, ChangesState, Handler, InputArity, Interaction, InteractionDescriptor,
    JsonCodec, NoError, PortableSchema,
    control::{
        Actor, AllowAll, ApplyFailure, ApplyPermit, ApplyResult, ApprovalDecision, ApprovalId,
        ApprovalRecord, AsyncAuthorityStore, AsyncControlPolicy, AsyncControlledEffect,
        AsyncControlledHandler, AsyncExecutionJournal, AttemptId, AttemptRecord, AuthorityStore,
        BeginAttempt, CommitReceipt, ControlError, ControlFault, ControlInteractionRef,
        ControlOutcome, ControlPolicy, ControlRequestOptions, ControlledEffect, ControlledHandler,
        DeterministicIds, DurationMillis, ExecutionJournal, FallibleControlRevocation, GrantId,
        GrantRecord, InMemoryControlStore, InteractionIdempotencyKey, LeaseClaim, LeaseRecord,
        LeaseRequest, ManualClock, NormalizedInput, PortableProposal,
        PortableProposalWithoutDigest, PortableReceipt, PreconditionPhase, ProposalId,
        ProposalRecord, PublicProposal, ReceiptChainAnchor, ReceiptId, ReceiptRecord,
        ReconcileContext, Reconciliation, RequestIdempotencyTuple, RevocationFence, StoreInsert,
        Verification, resolve_request_idempotency_key, validate_preconditions,
        validate_request_idempotency_key, validate_revocation_key, verify_receipt_chain,
    },
    handoff::{
        HandoffDiagnosticCode, HandoffFaultCause, HandoffInvocation, HandoffOutcome,
        HandoffRequestMeta, HandoffResult, checked_handoff,
    },
    interaction_id,
    lifecycle::{
        Admission, AdmissionDecision, AdmissionRequest, BindResult, CallerError,
        CoordinatedInvocation, CoordinationFuture, FallibleBindingRevocation, InstallationId,
        InvocationCertainty, InvocationContinuation, InvocationCoordinator, NativeInteraction,
        NativeValueDispatcher, NativeValueFault, NativeValueOutcome, ProjectionModes,
        RealizationId, RequestCapability, RequestCapabilityFault, RequestControlDigest,
        RequestError, RequestIdentity, admit_all, bind, bind_with_revocation, compile_interaction,
        coordinate_binding, direct_realization, identified_request_realization, install,
        native_request_realization, project, restrict_binding, select, select_native,
    },
};
use futures::{channel::oneshot, executor::block_on, task::noop_waker_ref};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

fn duration(ms: u64) -> Result<DurationMillis, Box<dyn Error>> {
    Ok(DurationMillis::new(ms)?)
}

fn idempotency_vector() -> Result<Value, Box<dyn Error>> {
    Ok(serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/control-idempotency-preconditions.json"
    ))?)
}

fn revocation_vector() -> Result<Value, Box<dyn Error>> {
    Ok(serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/revocation-fence.json"
    ))?)
}

fn receipt_chain_vector() -> Result<Value, Box<dyn Error>> {
    Ok(serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/receipt-chain.json"
    ))?)
}

fn handoff_rejection_vector() -> Result<Value, Box<dyn Error>> {
    Ok(serde_json::from_str(include_str!(
        "../../../tests/conformance/v1/handoff-rejection.json"
    ))?)
}

fn patch_json_object(base: &mut Value, patch: &Value) -> Result<(), Box<dyn Error>> {
    let target = base.as_object_mut().ok_or("expected JSON object")?;
    let patch_obj = patch.as_object().ok_or("expected patch JSON object")?;
    for (k, v) in patch_obj {
        target.insert(k.clone(), v.clone());
    }
    Ok(())
}

// =============================================================================
// 1. ProposalDigest & PublicProposal golden parity (W4 + W5 + W6)
// =============================================================================

#[test]
fn proposal_digest_and_public_projection_match_conformance_vectors() -> Result<(), Box<dyn Error>> {
    let w5 = idempotency_vector()?;
    let base_val = &w5["digestVectors"]["baseProposalWithoutDigest"];
    let excluded: Vec<String> =
        serde_json::from_value(w5["digestVectors"]["publicProposalExcludedFields"].clone())?;

    for case in w5["digestVectors"]["cases"]
        .as_array()
        .ok_or("missing W5 digest cases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        let mut candidate_val = base_val.clone();
        patch_json_object(&mut candidate_val, &case["patch"])?;
        let without: PortableProposalWithoutDigest = serde_json::from_value(candidate_val)?;
        let digest = without.proposal_digest()?;
        assert_eq!(
            digest,
            case["proposalDigest"].as_str().ok_or("digest")?,
            "W5 digest mismatch on {name}"
        );
        let proposal = PortableProposal::from_without_digest(without)?;
        proposal.verify_digest()?;
        let public: PublicProposal = proposal.to_public();
        let public_val = serde_json::to_value(&public)?;
        let public_obj = public_val.as_object().ok_or("public object")?;
        for field in &excluded {
            assert!(
                !public_obj.contains_key(field),
                "PublicProposal leaked journal-private field {field} on {name}"
            );
        }
    }

    let w4 = revocation_vector()?;
    let w4_base = &w4["digestVectors"]["baseProposalWithoutDigest"];
    for case in w4["digestVectors"]["cases"]
        .as_array()
        .ok_or("missing W4 digest cases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        let mut candidate_val = w4_base.clone();
        patch_json_object(&mut candidate_val, &case["patch"])?;
        let without: PortableProposalWithoutDigest = serde_json::from_value(candidate_val)?;
        let digest = without.proposal_digest()?;
        assert_eq!(
            digest,
            case["proposalDigest"].as_str().ok_or("digest")?,
            "W4 digest mismatch on {name}"
        );
        let proposal = PortableProposal::from_without_digest(without)?;
        let public_val = serde_json::to_value(proposal.to_public())?;
        let public_obj = public_val.as_object().ok_or("public object")?;
        for field in &excluded {
            assert!(
                !public_obj.contains_key(field),
                "PublicProposal leaked journal-private field {field} on {name}"
            );
        }
    }
    Ok(())
}

// =============================================================================
// 2. ASCII key validation (idempotencyKey & revocationKey)
// =============================================================================

fn extract_validation_input(case: &Value) -> Result<String, Box<dyn Error>> {
    if let Some(val) = case.get("value").and_then(Value::as_str) {
        return Ok(val.to_owned());
    }
    let ch = case["repeat"]["char"].as_str().ok_or("repeat char")?;
    let count = usize::try_from(case["repeat"]["count"].as_u64().ok_or("repeat count")?)?;
    Ok(ch.repeat(count))
}

#[test]
fn idempotency_and_revocation_key_validation_match_vectors() -> Result<(), Box<dyn Error>> {
    let w5 = idempotency_vector()?;
    for case in w5["idempotencyKeyValidation"]["cases"]
        .as_array()
        .ok_or("missing idempotency key validation cases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        let key = extract_validation_input(case)?;
        let valid = case["valid"].as_bool().ok_or("valid")?;
        let res = validate_request_idempotency_key(&key);
        assert_eq!(res.is_ok(), valid, "idempotencyKey case {name}");
        if !valid {
            let err = res.err().ok_or("expected error")?;
            assert_eq!(err.code(), case["code"].as_str().ok_or("code")?, "{name}");
        }
    }

    let w4 = revocation_vector()?;
    for case in w4["revocationKeyValidation"]["cases"]
        .as_array()
        .ok_or("missing revocation key validation cases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        let key = extract_validation_input(case)?;
        let valid = case["valid"].as_bool().ok_or("valid")?;
        let res = validate_revocation_key(&key);
        assert_eq!(res.is_ok(), valid, "revocationKey case {name}");
        if !valid {
            let err = res.err().ok_or("expected error")?;
            assert_eq!(err.code(), case["code"].as_str().ok_or("code")?, "{name}");
        }
    }
    Ok(())
}

// =============================================================================
// 3. W5 Idempotency Scope, Policy Re-check, notAppliedFence, W6 Preconditions
// =============================================================================

#[derive(Clone)]
struct RecordingRequestPolicy {
    allow_request: Arc<AtomicBool>,
    request_checks: Arc<AtomicUsize>,
    preflight_checks: Arc<AtomicUsize>,
}

impl Default for RecordingRequestPolicy {
    fn default() -> Self {
        Self {
            allow_request: Arc::new(AtomicBool::new(true)),
            request_checks: Arc::new(AtomicUsize::new(0)),
            preflight_checks: Arc::new(AtomicUsize::new(0)),
        }
    }
}

#[derive(Debug)]
struct PolicyDenied(&'static str);
impl std::fmt::Display for PolicyDenied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl Error for PolicyDenied {}

impl ControlPolicy for RecordingRequestPolicy {
    type Error = PolicyDenied;

    fn request(&self, _proposal: &ProposalRecord) -> Result<(), Self::Error> {
        self.request_checks.fetch_add(1, Ordering::SeqCst);
        if self.allow_request.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(PolicyDenied("request denied"))
        }
    }

    fn approve(&self, _: &ProposalRecord, _: &ApprovalRecord) -> Result<(), Self::Error> {
        Ok(())
    }

    fn grant(
        &self,
        _: &ProposalRecord,
        _: &ApprovalRecord,
        _: &GrantRecord,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    fn execute(
        &self,
        _: &ProposalRecord,
        _: &GrantRecord,
        _: &Actor,
        _: &InteractionIdempotencyKey,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    fn preflight(&self, _: &ProposalRecord, _: &GrantRecord) -> Result<(), Self::Error> {
        self.preflight_checks.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn reconcile(
        &self,
        _: &AttemptRecord,
        _: Option<&ReceiptRecord>,
        _: &Actor,
    ) -> Result<(), Self::Error> {
        Ok(())
    }
}

struct DocStateEffect {
    docs: HashMap<String, u64>,
    plan_calls: usize,
    apply_calls: usize,
    reconcile_calls: usize,
    use_custom_checker: bool,
    force_uncertain_apply: bool,
    reconcile_not_applied: bool,
}

impl DocStateEffect {
    fn new(use_custom_checker: bool) -> Self {
        let mut docs = HashMap::new();
        docs.insert("doc-1".to_owned(), 3);
        docs.insert("doc-2".to_owned(), 1);
        Self {
            docs,
            plan_calls: 0,
            apply_calls: 0,
            reconcile_calls: 0,
            use_custom_checker,
            force_uncertain_apply: false,
            reconcile_not_applied: false,
        }
    }
}

impl ControlledEffect for DocStateEffect {
    type ApplyError = ControlFault;
    type VerifyError = ControlFault;
    type ReconcileError = ControlFault;

    fn apply(
        &mut self,
        _input: &NormalizedInput,
        _permit: ApplyPermit,
    ) -> Result<ApplyResult, ApplyFailure<Self::ApplyError>> {
        self.apply_calls += 1;
        if self.force_uncertain_apply {
            return Err(ApplyFailure::Uncertain(
                ControlFault::new("net.drop", "connection dropped")
                    .unwrap_or_else(|_| unreachable!()),
            ));
        }
        Ok(
            ApplyResult::new(br#"{"ok":true}"#.to_vec(), b"proof".to_vec())
                .unwrap_or_else(|_| unreachable!()),
        )
    }

    fn verify(
        &mut self,
        _input: &NormalizedInput,
        _applied: &ApplyResult,
    ) -> Result<Verification, Self::VerifyError> {
        Ok(Verification::Completed)
    }

    fn reconcile(
        &mut self,
        _input: &NormalizedInput,
        _context: ReconcileContext<'_>,
    ) -> Result<Reconciliation, Self::ReconcileError> {
        self.reconcile_calls += 1;
        if self.reconcile_not_applied {
            Ok(Reconciliation::NotApplied(
                ControlFault::new("absent", "remote absent").unwrap_or_else(|_| unreachable!()),
            ))
        } else {
            Ok(Reconciliation::Applied(
                ApplyResult::new(br#"{"ok":true}"#.to_vec(), b"reconciled".to_vec())
                    .unwrap_or_else(|_| unreachable!()),
            ))
        }
    }

    fn plan_baseline(&mut self, _input: &NormalizedInput) -> Result<Option<Value>, ControlError> {
        self.plan_calls += 1;
        let rev = self.docs.get("doc-1").copied().unwrap_or(0);
        Ok(Some(json!({ "revision": rev })))
    }

    fn check_precondition(
        &mut self,
        input: &NormalizedInput,
        preconditions: &Value,
        _phase: PreconditionPhase,
    ) -> Result<bool, ControlError> {
        self.plan_calls += 1;
        if !self.use_custom_checker {
            return Ok(self
                .plan_baseline(input)?
                .is_some_and(|b| boundary_core::control::json_equals(&b, preconditions)));
        }
        let doc_id = preconditions
            .get("docId")
            .and_then(Value::as_str)
            .unwrap_or("doc-1");
        let expected_rev = preconditions
            .get("expectedRevision")
            .and_then(Value::as_u64)
            .ok_or(ControlError::InvalidPrecondition(
                "missing expectedRevision",
            ))?;
        Ok(self.docs.get(doc_id).copied() == Some(expected_rev))
    }
}

#[test]
fn w5_idempotency_scope_and_not_applied_fence_conformance() -> Result<(), Box<dyn Error>> {
    let w5 = idempotency_vector()?;
    for case in w5["idempotencyScopeCases"]["cases"]
        .as_array()
        .ok_or("missing scope cases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        let first = &case["first"];
        let second = &case["second"];

        let policy = RecordingRequestPolicy::default();
        policy.allow_request.store(
            first["policyRequestAllows"].as_bool().ok_or("allow")?,
            Ordering::SeqCst,
        );
        let clock = ManualClock::new(1_000);
        let interaction1 = ControlInteractionRef::new(
            first["interactionId"].as_str().ok_or("id")?,
            first["contractDigest"].as_str().ok_or("digest")?,
        )?;
        let mut handler = ControlledHandler::new(
            interaction1,
            InMemoryControlStore::default(),
            clock.clone(),
            DeterministicIds::new("w5")?,
            policy.clone(),
        );
        let mut effect = DocStateEffect::new(true);
        // Ensure preconditions present on first are satisfied at plan arrival:
        if let Some(p) = first.get("preconditions")
            && let Some(rev) = p.get("expectedRevision").and_then(Value::as_u64)
        {
            effect.docs.insert("doc-1".to_owned(), rev);
        }

        let input1 =
            NormalizedInput::new("application/json", serde_json::to_vec(&first["input"])?)?;
        let opts1 = ControlRequestOptions {
            request_idempotency_key: Some(
                first["idempotencyKey"].as_str().ok_or("key")?.to_owned(),
            ),
            preconditions: first.get("preconditions").cloned(),
            ..ControlRequestOptions::default()
        };
        let p1 = handler.request_with_options(
            input1,
            Actor::new(first["requestedBy"].as_str().ok_or("actor")?)?,
            duration(60_000)?,
            opts1,
            &mut effect,
        )?;
        let plan_calls_after_first = effect.plan_calls;

        // Optional active attempt lease during replay
        if case["attemptLeaseActive"] == true {
            let approval = handler.approve(
                p1.id(),
                ApprovalDecision::Approved,
                Actor::new("approver")?,
                duration(50_000)?,
            )?;
            let grant = handler.grant(approval.id(), Actor::new("grantor")?, duration(40_000)?)?;
            effect.force_uncertain_apply = true;
            let _ = handler.execute(
                grant.id(),
                InteractionIdempotencyKey::new("exec-active")?,
                Actor::new("worker")?,
                duration(10_000)?,
                &mut effect,
            )?;
        }

        // Second request (possibly under a different interaction/contract)
        let second_interaction = ControlInteractionRef::new(
            second["interactionId"].as_str().ok_or("id2")?,
            second["contractDigest"].as_str().ok_or("digest2")?,
        )?;
        let (_old_ref, store, c, ids, pol) = handler.into_parts();
        let mut handler2 = ControlledHandler::new(second_interaction, store, c, ids, pol);
        policy.allow_request.store(
            second["policyRequestAllows"].as_bool().ok_or("allow2")?,
            Ordering::SeqCst,
        );

        let input2 =
            NormalizedInput::new("application/json", serde_json::to_vec(&second["input"])?)?;
        let opts2 = ControlRequestOptions {
            request_idempotency_key: Some(
                second["idempotencyKey"].as_str().ok_or("key2")?.to_owned(),
            ),
            preconditions: second.get("preconditions").cloned(),
            ..ControlRequestOptions::default()
        };
        let res2 = handler2.request_with_options(
            input2,
            Actor::new(second["requestedBy"].as_str().ok_or("actor2")?)?,
            duration(60_000)?,
            opts2,
            &mut effect,
        );

        match case["outcome"].as_str().ok_or("outcome")? {
            "existing-proposal" => {
                let p2 = res2?;
                assert_eq!(p1.id(), p2.id(), "{name}");
                assert_eq!(
                    effect.plan_calls, plan_calls_after_first,
                    "replay must not re-run plan on {name}"
                );
            }
            "new-proposal" => {
                let p2 = res2?;
                assert_ne!(p1.id(), p2.id(), "{name}");
            }
            "rejected" => {
                let err = res2.err().ok_or("expected rejection")?;
                assert_eq!(err.code(), case["code"].as_str().ok_or("code")?, "{name}");
            }
            other => return Err(format!("unknown outcome {other}").into()),
        }
        if let Some(expected_checks) = case.get("policyRequestChecks").and_then(Value::as_u64) {
            assert_eq!(
                policy.request_checks.load(Ordering::SeqCst) as u64,
                expected_checks,
                "{name}"
            );
        }
        if let Some(expected_proposals) = case.get("proposalsCreated").and_then(Value::as_u64) {
            assert_eq!(
                handler2.store().proposal_count() as u64,
                expected_proposals,
                "{name}"
            );
        }
    }

    // notAppliedFenceCases
    let clock = ManualClock::new(1_000);
    let interaction = ControlInteractionRef::new("ledger.debit", "sha256:cccc")?;
    let mut handler = ControlledHandler::new(
        interaction,
        InMemoryControlStore::default(),
        clock.clone(),
        DeterministicIds::new("fence")?,
        AllowAll,
    );
    let mut effect = DocStateEffect::new(true);
    effect.force_uncertain_apply = true;
    effect.reconcile_not_applied = true;
    let input = NormalizedInput::new(
        "application/json",
        br#"{"accountId":"acct-1","cents":500}"#.to_vec(),
    )?;
    let p = handler.request_with_options(
        input.clone(),
        Actor::new("actor-alice")?,
        duration(60_000)?,
        ControlRequestOptions {
            request_idempotency_key: Some("cmd-1".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut effect,
    )?;
    let approval = handler.approve(
        p.id(),
        ApprovalDecision::Approved,
        Actor::new("approver")?,
        duration(50_000)?,
    )?;
    let grant = handler.grant(approval.id(), Actor::new("grantor")?, duration(40_000)?)?;
    let initial = handler.execute(
        grant.id(),
        InteractionIdempotencyKey::new("exec-1")?,
        Actor::new("worker-1")?,
        duration(5_000)?,
        &mut effect,
    )?;
    let attempt_id = match initial {
        ControlOutcome::Uncertain { attempt_id, .. } => attempt_id,
        other => return Err(format!("expected uncertain, got {other:?}").into()),
    };
    let tuple = RequestIdempotencyTuple::new(Actor::new("actor-alice")?, "ledger.debit", "cmd-1")?;
    // Case 1: live lease refuses reconcile settlement to not-applied & records no tombstone
    let while_live = handler.reconcile(
        &attempt_id,
        Actor::new("reconciler")?,
        duration(5_000)?,
        &mut effect,
    )?;
    assert!(matches!(while_live, ControlOutcome::Uncertain { .. }));
    assert!(!handler.store().is_fenced(&tuple));

    // Case 2: after lease expires, settle to not-applied -> permanently fences delayed packet
    clock.advance(duration(6_000)?)?;
    let settled = handler.reconcile(
        &attempt_id,
        Actor::new("reconciler")?,
        duration(5_000)?,
        &mut effect,
    )?;
    assert!(matches!(settled, ControlOutcome::NotApplied(_)));
    assert!(handler.store().is_fenced(&tuple));

    let delayed = handler.request_with_options(
        input,
        Actor::new("actor-alice")?,
        duration(60_000)?,
        ControlRequestOptions {
            request_idempotency_key: Some("cmd-1".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut effect,
    );
    let err = delayed.err().ok_or("expected fenced rejection")?;
    assert_eq!(err.code(), "CONTROL_IDEMPOTENCY_FENCED");
    assert_eq!(handler.store().proposal_count(), 1);
    assert_eq!(handler.store().attempt_count(), 1);
    assert_eq!(effect.apply_calls, 1);
    Ok(())
}

#[test]
fn w6_preconditions_and_baseline_fallback_conformance() -> Result<(), Box<dyn Error>> {
    // 1. Null preconditions rejected (API + JSON deserialization)
    assert_eq!(
        validate_preconditions(&Value::Null)
            .err()
            .ok_or("expected null rejection")?
            .code(),
        "CONTROL_INVALID_PRECONDITION"
    );
    let null_proposal_json = json!({
        "id": "p-1",
        "interaction": { "interaction_id": "docs.edit", "contract_digest": "sha256:abc" },
        "input": { "encoding": "application/json", "bytes": [123, 125], "fingerprint": vec![0u8; 32] },
        "requested_by": "alice",
        "requested_at": 1,
        "expires_at": 100,
        "preconditions": null
    });
    assert!(serde_json::from_value::<ProposalRecord>(null_proposal_json).is_err());

    let w5 = idempotency_vector()?;
    for case in w5["preconditionCases"]
        .as_array()
        .ok_or("missing precondition cases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        if name == "null-preconditions-rejected-for-ts-rust-parity" {
            let clock = ManualClock::new(1_000);
            let mut handler = ControlledHandler::new(
                ControlInteractionRef::new("docs.edit", "sha256:abc")?,
                InMemoryControlStore::default(),
                clock,
                DeterministicIds::new("pre")?,
                AllowAll,
            );
            let mut effect = DocStateEffect::new(true);
            let err = handler
                .request_with_options(
                    NormalizedInput::new("application/json", b"{}".to_vec())?,
                    Actor::new("alice")?,
                    duration(10_000)?,
                    ControlRequestOptions {
                        preconditions: Some(Value::Null),
                        ..ControlRequestOptions::default()
                    },
                    &mut effect,
                )
                .err()
                .ok_or("null rejected")?;
            assert_eq!(err.code(), "CONTROL_INVALID_PRECONDITION");
            continue;
        }

        let use_custom = case
            .get("hasCustomCheckPrecondition")
            .and_then(Value::as_bool)
            != Some(false);
        let policy = RecordingRequestPolicy::default();
        let mut handler = ControlledHandler::new(
            ControlInteractionRef::new("docs.edit", "sha256:abc")?,
            InMemoryControlStore::default(),
            ManualClock::new(1_000),
            DeterministicIds::new("pre")?,
            policy.clone(),
        );
        let mut effect = DocStateEffect::new(use_custom);
        if use_custom {
            effect.docs.insert(
                "doc-1".to_owned(),
                case["hostStateAtPlan"]["doc-1"]["revision"]
                    .as_u64()
                    .ok_or("rev")?,
            );
        } else {
            effect.docs.insert(
                "doc-1".to_owned(),
                case["planBaselineAtPlan"]["revision"]
                    .as_u64()
                    .ok_or("plan rev")?,
            );
        }

        let preconds = case["preconditions"].clone();
        let req = handler.request_with_options(
            NormalizedInput::new("application/json", b"{}".to_vec())?,
            Actor::new("alice")?,
            duration(50_000)?,
            ControlRequestOptions {
                preconditions: Some(preconds),
                ..ControlRequestOptions::default()
            },
            &mut effect,
        );

        if case["failedAt"].as_str() == Some("plan") {
            let err = req.err().ok_or("expected plan precondition failure")?;
            assert_eq!(err.code(), "CONTROL_PRECONDITION_FAILED", "{name}");
            assert_eq!(handler.store().proposal_count(), 0, "{name}");
            continue;
        }

        let proposal = req?;
        let approval = handler.approve(
            proposal.id(),
            ApprovalDecision::Approved,
            Actor::new("approver")?,
            duration(40_000)?,
        )?;
        let grant = handler.grant(approval.id(), Actor::new("grantor")?, duration(30_000)?)?;

        if use_custom {
            effect.docs.insert(
                "doc-1".to_owned(),
                case["hostStateAtExecute"]["doc-1"]["revision"]
                    .as_u64()
                    .ok_or("exec rev")?,
            );
        } else {
            effect.docs.insert(
                "doc-1".to_owned(),
                case["planBaselineAtExecute"]["revision"]
                    .as_u64()
                    .ok_or("exec plan rev")?,
            );
        }

        let exec = handler.execute(
            grant.id(),
            InteractionIdempotencyKey::new("exec")?,
            Actor::new("worker")?,
            duration(5_000)?,
            &mut effect,
        );

        match case["expectedOutcome"].as_str().ok_or("expectedOutcome")? {
            "rejected" => {
                let err = exec.err().ok_or("expected execute precondition failure")?;
                assert_eq!(err.code(), "CONTROL_PRECONDITION_FAILED", "{name}");
                assert_eq!(handler.store().attempt_count(), 0, "{name}");
                assert_eq!(policy.preflight_checks.load(Ordering::SeqCst), 0, "{name}");
                assert_eq!(effect.apply_calls, 0, "{name}");
            }
            "completed" => {
                assert!(matches!(exec?, ControlOutcome::Completed(_)), "{name}");
                assert_eq!(handler.store().attempt_count(), 1, "{name}");
                assert_eq!(policy.preflight_checks.load(Ordering::SeqCst), 1, "{name}");
                assert_eq!(effect.apply_calls, 1, "{name}");
            }
            other => return Err(format!("unknown expectedOutcome {other}").into()),
        }
    }
    Ok(())
}

// =============================================================================
// 4. Handoff requestMeta + contract.idempotencyKey + 3 new Fault Causes
// =============================================================================

#[derive(Debug, Deserialize, JsonSchema, Serialize)]
#[serde(deny_unknown_fields)]
struct PublishDoc {
    #[serde(default)]
    request: Option<RequestMetaInput>,
    #[serde(rename = "docId")]
    doc_id: String,
}

#[derive(Debug, Deserialize, JsonSchema, Serialize)]
#[serde(untagged)]
enum StrOrInt {
    Str(String),
    Int(i64),
}

#[derive(Debug, Deserialize, JsonSchema, Serialize)]
#[serde(deny_unknown_fields)]
struct RequestMetaInput {
    id: StrOrInt,
}

impl Interaction for PublishDoc {
    const ID: boundary_core::StaticInteractionId = interaction_id!("docs.publish");
    type Output = String;
    type Error = NoError;
    type Effect = ChangesState;
    type InputCodec = JsonCodec<Self>;
    type OutputCodec = JsonCodec<String>;
    type ErrorCodec = NoError;

    fn footprint() -> ChangeFootprint {
        ChangeFootprint::new(&["docs"], &["docs"])
    }
}

struct PublishRequest {
    seen_meta: Mutex<Vec<Option<HandoffRequestMeta>>>,
}
impl PublishRequest {
    fn new() -> Self {
        Self {
            seen_meta: Mutex::new(Vec::new()),
        }
    }
}
impl RequestCapability<PublishDoc, ()> for PublishRequest {
    async fn request<'a>(
        &'a self,
        (): &'a (),
        input: PublishDoc,
    ) -> Result<Value, RequestCapabilityFault> {
        Ok(json!({ "doc": input.doc_id }))
    }

    async fn request_with_meta<'a>(
        &'a self,
        (): &'a (),
        input: PublishDoc,
        request_meta: Option<&'a HandoffRequestMeta>,
    ) -> Result<Value, RequestCapabilityFault> {
        self.seen_meta
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(request_meta.cloned());
        Ok(json!({ "doc": input.doc_id }))
    }
}

struct PublishRequestWrapper(Arc<PublishRequest>);
impl RequestCapability<PublishDoc, ()> for PublishRequestWrapper {
    async fn request<'a>(
        &'a self,
        ctx: &'a (),
        input: PublishDoc,
    ) -> Result<Value, RequestCapabilityFault> {
        self.0.request(ctx, input).await
    }

    async fn request_with_meta<'a>(
        &'a self,
        ctx: &'a (),
        input: PublishDoc,
        request_meta: Option<&'a HandoffRequestMeta>,
    ) -> Result<Value, RequestCapabilityFault> {
        self.0.request_with_meta(ctx, input, request_meta).await
    }
}

struct NativePublishDispatcher;
impl NativeValueDispatcher<()> for NativePublishDispatcher {
    fn dispatch(
        &self,
        (): &(),
        _interaction: &InteractionDescriptor,
        input: &Value,
    ) -> Result<NativeValueOutcome, NativeValueFault> {
        Ok(NativeValueOutcome::Proposed(json!({
            "doc": input.get("docId").cloned().unwrap_or(Value::Null)
        })))
    }
}

struct DenyAllAdmission;
impl Admission<()> for DenyAllAdmission {
    async fn admit<'a>(&'a self, _: AdmissionRequest<'a, ()>) -> AdmissionDecision {
        AdmissionDecision::Deny {
            code: "POLICY_DENIED".to_owned(),
        }
    }
}

struct PublishDirect;
impl Handler<PublishDoc, ()> for PublishDirect {
    async fn handle(&self, (): &(), input: PublishDoc) -> Result<String, NoError> {
        Ok(input.doc_id)
    }
}

#[test]
fn handoff_request_meta_and_conflict_fault_causes_conformance() -> Result<(), Box<dyn Error>> {
    let w5 = idempotency_vector()?;
    let contract_without_path = compile_interaction::<PublishDoc>()?;
    let contract_builder = boundary_core::InteractionContract::builder(
        "docs.publish",
        contract_without_path
            .descriptor()
            .contract()
            .input_schema()
            .clone(),
        contract_without_path
            .descriptor()
            .contract()
            .output_schema()
            .clone(),
    )
    .reads(["docs"])
    .changes(["docs"])
    .idempotency_key("request.id");
    let contract_with_path = contract_builder.finish()?;

    // Also test CheckedHandoff + wire deserialization on every requestMetaCase
    let preview_schema = PortableSchema::of_type(boundary_core::SchemaType::Object);
    let request_id = RequestIdentity::new(
        RequestControlDigest::parse(format!("sha256:{}", "1".repeat(64)))?,
        preview_schema,
    );
    let projection = project([select(
        "publish",
        &contract_without_path,
        ProjectionModes::DirectAndRequest,
    )?])?;
    let request_cap = Arc::new(PublishRequest::new());
    let installation = install(
        InstallationId::new("inst:docs:1")?,
        [
            direct_realization(
                &contract_without_path,
                RealizationId::new("rel:docs:direct")?,
                PublishDirect,
            ),
            identified_request_realization(
                &contract_without_path,
                RealizationId::new("rel:docs:request")?,
                request_id.clone(),
                PublishRequestWrapper(Arc::clone(&request_cap)),
            ),
        ],
    )?;
    let bound = match bind(&projection, &installation.installation, admit_all()) {
        BindResult::Bound(b) => b,
        BindResult::Unrealized(_) => return Err("failed to bind".into()),
    };
    let manifest = bound.binding.manifest();

    for case in w5["requestMetaCases"]
        .as_array()
        .ok_or("missing requestMetaCases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        let mode = case["mode"].as_str().ok_or("mode")?;
        let has_meta = case["hasRequestMeta"].as_bool().ok_or("hasRequestMeta")?;
        let path = case["contractIdempotencyKeyPath"].as_str();
        let input = &case["input"];
        let accepted = case["accepted"].as_bool().ok_or("accepted")?;

        if mode == "direct" && has_meta {
            let mut wire = serde_json::to_value(HandoffInvocation::new(
                manifest,
                contract_without_path.interaction_id(),
                boundary_core::lifecycle::InteractionMode::Direct,
                input.clone(),
            )?)?;
            wire["requestMeta"] = case["requestMeta"].clone();
            assert!(
                serde_json::from_value::<HandoffInvocation>(wire).is_err(),
                "direct invocation with requestMeta must fail wire parse ({name})"
            );
            let meta: HandoffRequestMeta = serde_json::from_value(case["requestMeta"].clone())?;
            assert_eq!(
                HandoffInvocation::new_with_request_meta(
                    manifest,
                    contract_without_path.interaction_id(),
                    boundary_core::lifecycle::InteractionMode::Direct,
                    input.clone(),
                    meta,
                )
                .err()
                .ok_or("direct rejected")?
                .code(),
                HandoffDiagnosticCode::InvalidInvocation
            );
            continue;
        }

        let explicit_key = if has_meta {
            case["requestMeta"]["idempotencyKey"].as_str()
        } else {
            None
        };
        let resolved = resolve_request_idempotency_key(explicit_key, path, input);
        if accepted {
            let key = resolved?;
            if let Some(expected) = case.get("resolvedIdempotencyKey").and_then(Value::as_str) {
                assert_eq!(key.as_deref(), Some(expected), "{name}");
            }
            if has_meta {
                let meta: HandoffRequestMeta = serde_json::from_value(case["requestMeta"].clone())?;
                let inv = HandoffInvocation::new_with_request_meta(
                    manifest,
                    contract_without_path.interaction_id(),
                    boundary_core::lifecycle::InteractionMode::Request,
                    input.clone(),
                    meta.clone(),
                )?;
                let outcome = block_on(checked_handoff(&bound.binding).invoke(inv, &()))?;
                assert!(matches!(outcome.result(), HandoffResult::Proposed { .. }));
                let recorded = request_cap
                    .seen_meta
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .last()
                    .cloned()
                    .flatten();
                assert_eq!(recorded.as_ref(), Some(&meta), "{name}");
            } else {
                let inv = HandoffInvocation::new(
                    manifest,
                    contract_without_path.interaction_id(),
                    boundary_core::lifecycle::InteractionMode::Request,
                    input.clone(),
                )?;
                let wire = serde_json::to_value(&inv)?;
                assert!(
                    wire.get("requestMeta").is_none(),
                    "absent requestMeta must be omitted ({name})"
                );
            }
        } else {
            let err = resolved.err().ok_or("expected key resolution error")?;
            assert_eq!(err.code(), case["code"].as_str().ok_or("code")?, "{name}");
        }
    }

    // Verify contract.idempotencyKey property is preserved on InteractionContract
    // and checked AFTER revocation/admission in CheckedHandoff (Polish #9e).
    assert_eq!(contract_with_path.idempotency_key(), Some("request.id"));
    {
        let native_desc = InteractionDescriptor::builder(contract_with_path.clone()).finish()?;
        let native_interaction = NativeInteraction::new(native_desc, InputArity::One);
        let native_proj = project([select_native(
            "publish",
            &native_interaction,
            ProjectionModes::Request,
        )?])?;
        let native_inst = install(
            InstallationId::new("inst:docs:native:1")?,
            [native_request_realization(
                &native_interaction,
                RealizationId::new("rel:docs:native:request")?,
                request_id,
                Arc::new(NativePublishDispatcher),
            )],
        )?;
        let bad_input_missing_key = json!({ "docId": "doc-missing-key" });

        // 1) Active admitted binding rejects missing contract.idempotencyKey after admission
        let admitted_bound = match bind(&native_proj, &native_inst.installation, admit_all()) {
            BindResult::Bound(b) => b,
            BindResult::Unrealized(_) => return Err("failed to bind native".into()),
        };
        let inv_missing = HandoffInvocation::new(
            admitted_bound.binding.manifest(),
            contract_with_path.id(),
            boundary_core::lifecycle::InteractionMode::Request,
            bad_input_missing_key.clone(),
        )?;
        let outcome = block_on(checked_handoff(&admitted_bound.binding).invoke(inv_missing, &()))?;
        assert_eq!(outcome.certainty(), InvocationCertainty::NotStarted);
        assert!(matches!(
            outcome.result(),
            HandoffResult::Fault {
                cause: HandoffFaultCause::InvalidInvocation,
                ..
            }
        ));

        // 2) Revoked binding MUST return Revoked BEFORE contract.idempotencyKey extraction
        assert!(admitted_bound.controller.revoke());
        let inv_revoked = HandoffInvocation::new(
            admitted_bound.binding.manifest(),
            contract_with_path.id(),
            boundary_core::lifecycle::InteractionMode::Request,
            bad_input_missing_key.clone(),
        )?;
        let outcome = block_on(checked_handoff(&admitted_bound.binding).invoke(inv_revoked, &()))?;
        assert_eq!(outcome.certainty(), InvocationCertainty::NotStarted);
        assert!(matches!(
            outcome.result(),
            HandoffResult::Fault {
                cause: HandoffFaultCause::Revoked,
                ..
            }
        ));

        // 3) Denied admission MUST return Denied BEFORE contract.idempotencyKey extraction
        let denied_bound = match bind(&native_proj, &native_inst.installation, DenyAllAdmission) {
            BindResult::Bound(b) => b,
            BindResult::Unrealized(_) => return Err("failed to bind denied native".into()),
        };
        let inv_denied = HandoffInvocation::new(
            denied_bound.binding.manifest(),
            contract_with_path.id(),
            boundary_core::lifecycle::InteractionMode::Request,
            bad_input_missing_key,
        )?;
        let outcome = block_on(checked_handoff(&denied_bound.binding).invoke(inv_denied, &()))?;
        assert_eq!(outcome.certainty(), InvocationCertainty::NotStarted);
        assert!(matches!(
            outcome.result(),
            HandoffResult::Denied { code } if code == "POLICY_DENIED"
        ));
    }

    // Verify null preconditions / null idempotencyKey rejected on HandoffRequestMeta
    assert!(
        serde_json::from_value::<HandoffRequestMeta>(json!({ "preconditions": null })).is_err()
    );
    assert!(
        serde_json::from_value::<HandoffRequestMeta>(json!({ "idempotencyKey": null })).is_err()
    );

    // Verify 3 new HandoffFaultCause variants against handoff-rejection.json
    let hr = handoff_rejection_vector()?;
    for mapping in hr["requestOutcomeConflictMappings"]
        .as_array()
        .ok_or("missing requestOutcomeConflictMappings")?
    {
        let cause_str = mapping["outcomeCause"].as_str().ok_or("outcomeCause")?;
        let outcome_json = json!({
            "version": 1,
            "bindingDigest": manifest.binding_digest(),
            "installationId": manifest.installation_id(),
            "interactionId": "docs.publish",
            "expectedContractDigest": format!("sha256:{}", "2".repeat(64)),
            "actualContractDigest": format!("sha256:{}", "3".repeat(64)),
            "mode": "request",
            "realizationId": "rel:docs:request",
            "certainty": "not-started",
            "result": { "kind": "fault", "cause": cause_str }
        });
        let outcome: HandoffOutcome = serde_json::from_value(outcome_json)?;
        assert_eq!(outcome.certainty(), InvocationCertainty::NotStarted);

        // Must be rejected on Direct mode or non-NotStarted certainty
        let bad_direct = json!({
            "version": 1,
            "bindingDigest": manifest.binding_digest(),
            "installationId": manifest.installation_id(),
            "interactionId": "docs.publish",
            "expectedContractDigest": format!("sha256:{}", "2".repeat(64)),
            "actualContractDigest": format!("sha256:{}", "3".repeat(64)),
            "mode": "direct",
            "realizationId": "rel:docs:direct",
            "certainty": "not-started",
            "result": { "kind": "fault", "cause": cause_str }
        });
        assert!(serde_json::from_value::<HandoffOutcome>(bad_direct).is_err());
    }
    Ok(())
}

// =============================================================================
// 5. W4 3-Tier Revocation, FenceBound, Async Suspension TOCTOU, Fail-Closed
// =============================================================================

#[derive(Default)]
struct RevContext {
    #[allow(dead_code)]
    revoked_root: Arc<AtomicBool>,
    principal: String,
    dispatches: AtomicUsize,
}

#[derive(Debug, Deserialize, JsonSchema, Serialize)]
#[serde(deny_unknown_fields)]
struct RootOp {
    val: String,
}

impl Interaction for RootOp {
    const ID: boundary_core::StaticInteractionId = interaction_id!("rev.op");
    type Output = String;
    type Error = NoError;
    type Effect = ChangesState;
    type InputCodec = JsonCodec<Self>;
    type OutputCodec = JsonCodec<String>;
    type ErrorCodec = NoError;

    fn footprint() -> ChangeFootprint {
        ChangeFootprint::new(&["rev"], &["rev"])
    }
}

struct RevHandler;
impl Handler<RootOp, RevContext> for RevHandler {
    async fn handle(&self, ctx: &RevContext, input: RootOp) -> Result<String, NoError> {
        ctx.dispatches.fetch_add(1, Ordering::SeqCst);
        Ok(input.val)
    }
}

struct RevRequest;
impl RequestCapability<RootOp, RevContext> for RevRequest {
    async fn request<'a>(
        &'a self,
        ctx: &'a RevContext,
        input: RootOp,
    ) -> Result<Value, RequestCapabilityFault> {
        ctx.dispatches.fetch_add(1, Ordering::SeqCst);
        Ok(json!({ "val": input.val }))
    }
}

struct SuspendingAdmission {
    resume: Mutex<Option<oneshot::Receiver<()>>>,
}
impl Admission<RevContext> for SuspendingAdmission {
    async fn admit<'a>(&'a self, _: AdmissionRequest<'a, RevContext>) -> AdmissionDecision {
        let rx = self
            .resume
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(rx) = rx {
            let _ = rx.await;
        }
        AdmissionDecision::Admit
    }
}

struct SuspendingCoordinator {
    resume: Mutex<Option<oneshot::Receiver<()>>>,
}
impl InvocationCoordinator<RevContext> for SuspendingCoordinator {
    fn coordinate<'a>(
        &'a self,
        _invocation: CoordinatedInvocation<'a, RevContext>,
        proceed: InvocationContinuation<'a>,
    ) -> CoordinationFuture<'a> {
        Box::pin(async move {
            let rx = self
                .resume
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some(rx) = rx {
                let _ = rx.await;
            }
            proceed.proceed().await
        })
    }
}

#[test]
fn w4_three_tier_revocation_and_fence_bound() -> Result<(), Box<dyn Error>> {
    let op = compile_interaction::<RootOp>()?;
    let proj = project([select("op", &op, ProjectionModes::DirectAndRequest)?])?;
    let preview = PortableSchema::of_type(boundary_core::SchemaType::Object);
    let installed = install(
        InstallationId::new("inst:rev:1")?,
        [
            direct_realization(&op, RealizationId::new("rel:rev:direct")?, RevHandler),
            identified_request_realization(
                &op,
                RealizationId::new("rel:rev:request")?,
                RequestIdentity::new(
                    RequestControlDigest::parse(format!("sha256:{}", "7".repeat(64)))?,
                    preview,
                ),
                RevRequest,
            ),
        ],
    )?;

    let fence = RevocationFence::new();
    let fence_binding = fence.clone();
    let root_binding = match bind_with_revocation(
        &proj,
        &installed.installation,
        admit_all(),
        move |ctx: &RevContext| fence_binding.is_revoked(Some(ctx.principal.as_str())),
    ) {
        BindResult::Bound(b) => b,
        BindResult::Unrealized(_) => return Err("failed to bind".into()),
    };
    let hop1 = match restrict_binding(&root_binding.binding, &proj, admit_all()) {
        BindResult::Bound(b) => b,
        BindResult::Unrealized(_) => return Err("failed hop1".into()),
    };
    let hop2 = match restrict_binding(&hop1.binding, &proj, admit_all()) {
        BindResult::Bound(b) => b,
        BindResult::Unrealized(_) => return Err("failed hop2".into()),
    };
    let sibling_binding = match bind(&proj, &installed.installation, admit_all()) {
        BindResult::Bound(b) => b,
        BindResult::Unrealized(_) => return Err("failed sibling".into()),
    };
    let handle = proj.handles().get("op", &op)?;

    // Tier 1: Binding revocation disables binding + restricted children, preserves Control & sibling
    let ctx_a = RevContext {
        principal: "root-A".to_owned(),
        ..RevContext::default()
    };
    let ctx_x = RevContext {
        principal: "root-X".to_owned(),
        ..RevContext::default()
    };

    // Persist a Control proposal + approval + grant before binding revocation
    let mut ctrl = ControlledHandler::new(
        ControlInteractionRef::new("rev.op", "sha256:contract")?,
        InMemoryControlStore::default(),
        ManualClock::new(1_000),
        DeterministicIds::new("tier")?,
        AllowAll,
    )
    .with_revocation(fence.clone());
    let mut effect = DocStateEffect::new(true);
    let persisted_p = ctrl.request_with_options(
        NormalizedInput::new("application/json", br#"{"val":"keep"}"#.to_vec())?,
        Actor::new("alice")?,
        duration(60_000)?,
        ControlRequestOptions {
            revocation_key: Some("root-X".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut effect,
    )?;

    // Revoke hop1 controller: hop1 & hop2 disabled, root & sibling still work, persisted Control still works!
    assert!(hop1.controller.revoke());
    assert!(matches!(
        block_on(hop2.binding.caller().call(
            &ctx_a,
            &handle,
            RootOp {
                val: "no".to_owned()
            }
        )),
        Err(CallerError::Revoked)
    ));
    assert!(matches!(
        block_on(hop1.binding.caller().request(
            &ctx_a,
            &handle,
            RootOp {
                val: "no".to_owned()
            }
        )),
        Err(RequestError::Revoked)
    ));
    assert_eq!(
        block_on(sibling_binding.binding.caller().call(
            &ctx_a,
            &handle,
            RootOp {
                val: "ok".to_owned()
            }
        ))?,
        "ok"
    );
    let persisted_a = ctrl.approve(
        persisted_p.id(),
        ApprovalDecision::Approved,
        Actor::new("approver")?,
        duration(50_000)?,
    )?;
    let persisted_g = ctrl.grant(persisted_a.id(), Actor::new("grantor")?, duration(40_000)?)?;
    assert!(matches!(
        ctrl.execute(
            persisted_g.id(),
            InteractionIdempotencyKey::new("persisted-exec")?,
            Actor::new("worker")?,
            duration(5_000)?,
            &mut effect,
        )?,
        ControlOutcome::Completed(_)
    ));

    // Tier 2: Authority-root revocation (root-A) + FenceBound + reconcile bypass
    // Start two in-flight (Uncertain) attempts under root-A before revoking root-A
    let mut in_flight_ids = Vec::new();
    let mut completed_before_fence_grant = None;
    effect.force_uncertain_apply = true;
    for i in 1..=2 {
        let p = ctrl.request_with_options(
            NormalizedInput::new("application/json", br#"{"val":"inflight"}"#.to_vec())?,
            Actor::new("alice")?,
            duration(60_000)?,
            ControlRequestOptions {
                revocation_key: Some("root-A".to_owned()),
                ..ControlRequestOptions::default()
            },
            &mut effect,
        )?;
        let a = ctrl.approve(
            p.id(),
            ApprovalDecision::Approved,
            Actor::new("approver")?,
            duration(50_000)?,
        )?;
        let g = ctrl.grant(a.id(), Actor::new("grantor")?, duration(40_000)?)?;
        if i == 1 {
            completed_before_fence_grant = Some(g.clone());
        }
        let res = ctrl.execute(
            g.id(),
            InteractionIdempotencyKey::new(format!("inflight-{i}"))?,
            Actor::new("worker")?,
            duration(5_000)?,
            &mut effect,
        )?;
        if let ControlOutcome::Uncertain { attempt_id, .. } = res {
            in_flight_ids.push(attempt_id);
        }
    }
    in_flight_ids.sort();

    // Also create a live proposal/approval/grant under root-A that hasn't executed yet
    let blocked_p = ctrl.request_with_options(
        NormalizedInput::new("application/json", br#"{"val":"blocked"}"#.to_vec())?,
        Actor::new("alice")?,
        duration(60_000)?,
        ControlRequestOptions {
            revocation_key: Some("root-A".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut effect,
    )?;
    let blocked_a = ctrl.approve(
        blocked_p.id(),
        ApprovalDecision::Approved,
        Actor::new("approver")?,
        duration(50_000)?,
    )?;
    let blocked_g = ctrl.grant(blocked_a.id(), Actor::new("grantor")?, duration(40_000)?)?;

    // Revoke root-A via RevocationFence::revoke and verify FenceBound!
    let bound = fence.revoke("root-A")?;
    assert_eq!(bound.revocation_key(), "root-A");
    assert_eq!(bound.upper_bound_attempt_ids(), in_flight_ids.as_slice());

    // Binding seam blocks root-A at root & hop2, while sibling root-X stays live!
    let hop2_live = match restrict_binding(&root_binding.binding, &proj, admit_all()) {
        BindResult::Bound(b) => b,
        BindResult::Unrealized(_) => return Err("failed hop2_live".into()),
    };
    assert!(matches!(
        block_on(root_binding.binding.caller().call(
            &ctx_a,
            &handle,
            RootOp {
                val: "no".to_owned()
            }
        )),
        Err(CallerError::Revoked)
    ));
    assert!(matches!(
        block_on(hop2_live.binding.caller().call(
            &ctx_a,
            &handle,
            RootOp {
                val: "no".to_owned()
            }
        )),
        Err(CallerError::Revoked)
    ));
    assert!(matches!(
        block_on(hop2_live.binding.caller().request(
            &ctx_a,
            &handle,
            RootOp {
                val: "no".to_owned()
            }
        )),
        Err(RequestError::Revoked)
    ));
    assert_eq!(
        block_on(hop2_live.binding.caller().call(
            &ctx_x,
            &handle,
            RootOp {
                val: "yes".to_owned()
            }
        ))?,
        "yes"
    );

    // Control seam blocks approve, grant, and pre-attempt execute under revoked root-A
    let pre_attempts = ctrl.store().attempt_count();
    let pre_applies = effect.apply_calls;
    assert_eq!(
        ctrl.approve(
            blocked_p.id(),
            ApprovalDecision::Approved,
            Actor::new("a")?,
            duration(1_000)?
        )
        .err()
        .ok_or("expected revoke")?
        .code(),
        "CONTROL_REVOKED"
    );
    assert_eq!(
        ctrl.grant(blocked_a.id(), Actor::new("g")?, duration(1_000)?)
            .err()
            .ok_or("expected revoke")?
            .code(),
        "CONTROL_REVOKED"
    );
    assert_eq!(
        ctrl.execute(
            blocked_g.id(),
            InteractionIdempotencyKey::new("blocked-exec")?,
            Actor::new("w")?,
            duration(1_000)?,
            &mut effect,
        )
        .err()
        .ok_or("expected revoke")?
        .code(),
        "CONTROL_REVOKED"
    );
    assert_eq!(ctrl.store().attempt_count(), pre_attempts);
    assert_eq!(effect.apply_calls, pre_applies);

    // Existing-attempt replay and reconcile bypass is_revoked!
    let replay_grant = completed_before_fence_grant.ok_or("missing grant")?;
    let replayed = ctrl.execute(
        replay_grant.id(),
        InteractionIdempotencyKey::new("inflight-1")?,
        Actor::new("worker")?,
        duration(5_000)?,
        &mut effect,
    )?;
    assert!(matches!(replayed, ControlOutcome::Uncertain { .. }));

    // Advance past lease expiry & reconcile both in-flight attempts (one completed, one not-applied)
    let (_ir, store, clock, ids, pol, rev) = ctrl.into_parts_with_revocation();
    clock.advance(duration(6_000)?)?;
    let mut ctrl = ControlledHandler::new(
        ControlInteractionRef::new("rev.op", "sha256:contract")?,
        store,
        clock,
        ids,
        pol,
    )
    .with_revocation(rev);

    effect.reconcile_not_applied = false;
    assert!(matches!(
        ctrl.reconcile(
            &in_flight_ids[0],
            Actor::new("rec")?,
            duration(5_000)?,
            &mut effect
        )?,
        ControlOutcome::Completed(_)
    ));
    effect.reconcile_not_applied = true;
    assert!(matches!(
        ctrl.reconcile(
            &in_flight_ids[1],
            Actor::new("rec")?,
            duration(5_000)?,
            &mut effect
        )?,
        ControlOutcome::NotApplied(_)
    ));

    // Tier 3: Installation revocation tears down all Bindings (even sibling_binding & root-X)
    assert!(installed.controller.revoke());
    assert!(matches!(
        block_on(sibling_binding.binding.caller().call(
            &ctx_x,
            &handle,
            RootOp {
                val: "no".to_owned()
            }
        )),
        Err(CallerError::Revoked)
    ));
    assert!(matches!(
        block_on(hop2_live.binding.caller().request(
            &ctx_x,
            &handle,
            RootOp {
                val: "no".to_owned()
            }
        )),
        Err(RequestError::Revoked)
    ));
    Ok(())
}

struct BetweenAttemptAndApplyStore {
    inner: InMemoryControlStore,
    on_claim: Option<oneshot::Receiver<()>>,
}

impl AsyncAuthorityStore for BetweenAttemptAndApplyStore {
    type Error = boundary_core::control::TestUtilError;
    fn insert_proposal(
        &mut self,
        r: ProposalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ProposalRecord>, Self::Error>> + Send {
        AsyncAuthorityStore::insert_proposal(&mut self.inner, r)
    }
    fn proposal<'a>(
        &'a self,
        id: &'a ProposalId,
    ) -> impl Future<Output = Result<Option<ProposalRecord>, Self::Error>> + Send + 'a {
        AsyncAuthorityStore::proposal(&self.inner, id)
    }
    fn insert_approval(
        &mut self,
        r: ApprovalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ApprovalRecord>, Self::Error>> + Send {
        AsyncAuthorityStore::insert_approval(&mut self.inner, r)
    }
    fn approval<'a>(
        &'a self,
        id: &'a ApprovalId,
    ) -> impl Future<Output = Result<Option<ApprovalRecord>, Self::Error>> + Send + 'a {
        AsyncAuthorityStore::approval(&self.inner, id)
    }
    fn insert_grant(
        &mut self,
        r: GrantRecord,
    ) -> impl Future<Output = Result<StoreInsert<GrantRecord>, Self::Error>> + Send {
        AsyncAuthorityStore::insert_grant(&mut self.inner, r)
    }
    fn grant<'a>(
        &'a self,
        id: &'a GrantId,
    ) -> impl Future<Output = Result<Option<GrantRecord>, Self::Error>> + Send + 'a {
        AsyncAuthorityStore::grant(&self.inner, id)
    }
    fn proposal_by_idempotency_key<'a>(
        &'a self,
        t: &'a RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<Option<ProposalRecord>, ControlError>> + Send + 'a {
        AsyncAuthorityStore::proposal_by_idempotency_key(&self.inner, t)
    }
    fn insert_proposal_idempotent(
        &mut self,
        r: ProposalRecord,
    ) -> impl Future<Output = Result<StoreInsert<ProposalRecord>, ControlError>> + Send {
        AsyncAuthorityStore::insert_proposal_idempotent(&mut self.inner, r)
    }
    fn is_not_applied_fenced<'a>(
        &'a self,
        t: &'a RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<bool, ControlError>> + Send + 'a {
        AsyncAuthorityStore::is_not_applied_fenced(&self.inner, t)
    }
    fn record_not_applied_fence(
        &mut self,
        t: RequestIdempotencyTuple,
    ) -> impl Future<Output = Result<(), ControlError>> + Send {
        AsyncAuthorityStore::record_not_applied_fence(&mut self.inner, t)
    }
}

impl AsyncExecutionJournal for BetweenAttemptAndApplyStore {
    type Error = boundary_core::control::TestUtilError;
    fn begin_attempt(
        &mut self,
        a: AttemptRecord,
    ) -> impl Future<Output = Result<BeginAttempt, Self::Error>> + Send {
        AsyncExecutionJournal::begin_attempt(&mut self.inner, a)
    }
    fn attempt<'a>(
        &'a self,
        id: &'a AttemptId,
    ) -> impl Future<Output = Result<Option<AttemptRecord>, Self::Error>> + Send + 'a {
        AsyncExecutionJournal::attempt(&self.inner, id)
    }
    fn claim_lease(
        &mut self,
        req: LeaseRequest,
    ) -> impl Future<Output = Result<LeaseClaim, Self::Error>> + Send {
        let rx = self.on_claim.take();
        let res = ExecutionJournal::claim_lease(&mut self.inner, req);
        async move {
            if let Some(rx) = rx {
                let _ = rx.await;
            }
            res
        }
    }
    fn receipt<'a>(
        &'a self,
        id: &'a AttemptId,
    ) -> impl Future<Output = Result<Option<ReceiptRecord>, Self::Error>> + Send + 'a {
        AsyncExecutionJournal::receipt(&self.inner, id)
    }
    fn commit_receipt<'a>(
        &'a mut self,
        expected: Option<&'a ReceiptId>,
        lease: &'a LeaseRecord,
        receipt: ReceiptRecord,
    ) -> impl Future<Output = Result<CommitReceipt, Self::Error>> + Send + 'a {
        AsyncExecutionJournal::commit_receipt(&mut self.inner, expected, lease, receipt)
    }
    fn attempt_by_key<'a>(
        &'a self,
        i: &'a ControlInteractionRef,
        k: &'a InteractionIdempotencyKey,
    ) -> impl Future<Output = Result<Option<AttemptRecord>, ControlError>> + Send + 'a {
        AsyncExecutionJournal::attempt_by_key(&self.inner, i, k)
    }
    fn in_flight_attempts_for_revocation_key<'a>(
        &'a self,
        rk: &'a str,
    ) -> impl Future<Output = Result<Vec<AttemptId>, ControlError>> + Send + 'a {
        AsyncExecutionJournal::in_flight_attempts_for_revocation_key(&self.inner, rk)
    }
}

struct AsyncDocEffect {
    apply_calls: usize,
    on_preflight: Option<oneshot::Receiver<()>>,
}

impl AsyncControlledEffect for AsyncDocEffect {
    type ApplyError = ControlFault;
    type VerifyError = ControlFault;
    type ReconcileError = ControlFault;

    fn apply<'a>(
        &'a mut self,
        _: &'a NormalizedInput,
        _: ApplyPermit,
    ) -> impl Future<Output = Result<ApplyResult, ApplyFailure<Self::ApplyError>>> + Send + 'a {
        self.apply_calls += 1;
        std::future::ready(Ok(
            ApplyResult::new(b"{}".to_vec(), b"p".to_vec()).unwrap_or_else(|_| unreachable!())
        ))
    }
    fn verify<'a>(
        &'a mut self,
        _: &'a NormalizedInput,
        _: &'a ApplyResult,
    ) -> impl Future<Output = Result<Verification, Self::VerifyError>> + Send + 'a {
        std::future::ready(Ok(Verification::Completed))
    }
    fn reconcile<'a>(
        &'a mut self,
        _: &'a NormalizedInput,
        _: ReconcileContext<'a>,
    ) -> impl Future<Output = Result<Reconciliation, Self::ReconcileError>> + Send + 'a {
        std::future::ready(Ok(Reconciliation::Uncertain(
            ControlFault::new("u", "u").unwrap_or_else(|_| unreachable!()),
        )))
    }
    fn check_precondition<'a>(
        &'a mut self,
        _: &'a NormalizedInput,
        _: &'a Value,
        phase: PreconditionPhase,
    ) -> impl Future<Output = Result<bool, ControlError>> + Send + 'a {
        let rx = if phase == PreconditionPhase::Execute {
            self.on_preflight.take()
        } else {
            None
        };
        async move {
            if let Some(rx) = rx {
                let _ = rx.await;
            }
            Ok(true)
        }
    }
}

struct SuspendingPreflightPolicy {
    on_preflight: Mutex<Option<oneshot::Receiver<()>>>,
}
impl AsyncControlPolicy for SuspendingPreflightPolicy {
    type Error = PolicyDenied;
    fn request<'a>(
        &'a self,
        _: &'a ProposalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
    fn approve<'a>(
        &'a self,
        _: &'a ProposalRecord,
        _: &'a ApprovalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
    fn grant<'a>(
        &'a self,
        _: &'a ProposalRecord,
        _: &'a ApprovalRecord,
        _: &'a GrantRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
    fn execute<'a>(
        &'a self,
        _: &'a ProposalRecord,
        _: &'a GrantRecord,
        _: &'a Actor,
        _: &'a InteractionIdempotencyKey,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
    fn preflight<'a>(
        &'a self,
        _: &'a ProposalRecord,
        _: &'a GrantRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        let rx = self
            .on_preflight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        async move {
            if let Some(rx) = rx {
                let _ = rx.await;
            }
            Ok(())
        }
    }
    fn reconcile<'a>(
        &'a self,
        _: &'a AttemptRecord,
        _: Option<&'a ReceiptRecord>,
        _: &'a Actor,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
}

#[test]
fn w4_async_suspension_toctou_and_fail_closed_predicates() -> Result<(), Box<dyn Error>> {
    let op = compile_interaction::<RootOp>()?;
    let proj = project([select("op", &op, ProjectionModes::Direct)?])?;
    let installed = install(
        InstallationId::new("inst:toctou:1")?,
        [direct_realization(
            &op,
            RealizationId::new("rel:toctou")?,
            RevHandler,
        )],
    )?;
    let handle = proj.handles().get("op", &op)?;

    // Case 1 & 2: revoke during parent admit & restricted child admit
    for child_suspends in [false, true] {
        let flag = Arc::new(AtomicBool::new(false));
        let flag_check = Arc::clone(&flag);
        let (send, recv) = oneshot::channel();
        let ctx = RevContext::default();
        let parent = match bind_with_revocation(
            &proj,
            &installed.installation,
            SuspendingAdmission {
                resume: Mutex::new(if child_suspends { None } else { Some(recv) }),
            },
            move |_: &RevContext| flag_check.load(Ordering::SeqCst),
        ) {
            BindResult::Bound(b) => b,
            BindResult::Unrealized(_) => return Err("bind failed".into()),
        };
        let (child_send, child_recv) = oneshot::channel();
        if child_suspends {
            let child = match restrict_binding(
                &parent.binding,
                &proj,
                SuspendingAdmission {
                    resume: Mutex::new(Some(child_recv)),
                },
            ) {
                BindResult::Bound(b) => b,
                BindResult::Unrealized(_) => return Err("restrict failed".into()),
            };
            let caller = child.binding.caller();
            let mut f = pin!(caller.call(
                &ctx,
                &handle,
                RootOp {
                    val: "x".to_owned()
                }
            ));
            assert!(matches!(
                f.as_mut()
                    .poll(&mut TaskContext::from_waker(noop_waker_ref())),
                Poll::Pending
            ));
            flag.store(true, Ordering::SeqCst);
            let _ = child_send.send(());
            assert!(matches!(block_on(f), Err(CallerError::Revoked)));
            assert_eq!(ctx.dispatches.load(Ordering::SeqCst), 0);
        } else {
            let child = match restrict_binding(&parent.binding, &proj, admit_all()) {
                BindResult::Bound(b) => b,
                BindResult::Unrealized(_) => return Err("restrict failed".into()),
            };
            let caller = child.binding.caller();
            let mut f = pin!(caller.call(
                &ctx,
                &handle,
                RootOp {
                    val: "x".to_owned()
                }
            ));
            assert!(matches!(
                f.as_mut()
                    .poll(&mut TaskContext::from_waker(noop_waker_ref())),
                Poll::Pending
            ));
            flag.store(true, Ordering::SeqCst);
            let _ = send.send(());
            let res = block_on(f);
            assert!(matches!(res, Err(CallerError::Revoked)));
            assert_eq!(ctx.dispatches.load(Ordering::SeqCst), 0);
        }
    }

    // Case 3: revoke during coordinator proceed
    {
        let flag = Arc::new(AtomicBool::new(false));
        let flag_check = Arc::clone(&flag);
        let (send, recv) = oneshot::channel();
        let bound = match bind_with_revocation(
            &proj,
            &installed.installation,
            admit_all(),
            move |_: &RevContext| flag_check.load(Ordering::SeqCst),
        ) {
            BindResult::Bound(b) => b,
            BindResult::Unrealized(_) => return Err("bind failed".into()),
        };
        let coordinated = coordinate_binding(
            *bound,
            SuspendingCoordinator {
                resume: Mutex::new(Some(recv)),
            },
        )?;
        let ctx = RevContext::default();
        let inv = HandoffInvocation::new(
            coordinated.binding.manifest(),
            op.interaction_id(),
            boundary_core::lifecycle::InteractionMode::Direct,
            json!({ "val": "x" }),
        )?;
        let handoff = checked_handoff(&coordinated.binding);
        let mut f = pin!(handoff.invoke(inv, &ctx));
        assert!(matches!(
            f.as_mut()
                .poll(&mut TaskContext::from_waker(noop_waker_ref())),
            Poll::Pending
        ));
        flag.store(true, Ordering::SeqCst);
        let _ = send.send(());
        let outcome = block_on(f)?;
        assert_eq!(outcome.certainty(), InvocationCertainty::NotStarted);
        assert!(matches!(
            outcome.result(),
            HandoffResult::Fault {
                cause: HandoffFaultCause::Revoked,
                ..
            }
        ));
        assert_eq!(ctx.dispatches.load(Ordering::SeqCst), 0);
    }

    // Case 4: revoke during execute preflight before begin_attempt -> fails closed, 0 attempts, 0 applies
    {
        let (send, recv) = oneshot::channel();
        let fence = RevocationFence::new();
        let mut handler = AsyncControlledHandler::new(
            ControlInteractionRef::new("rev.op", "sha256:c")?,
            BetweenAttemptAndApplyStore {
                inner: InMemoryControlStore::default(),
                on_claim: None,
            },
            ManualClock::new(1_000),
            DeterministicIds::new("preflight-rev")?,
            SuspendingPreflightPolicy {
                on_preflight: Mutex::new(Some(recv)),
            },
        )
        .with_revocation(fence.clone());
        let mut effect = AsyncDocEffect {
            apply_calls: 0,
            on_preflight: None,
        };
        let p = block_on(handler.request_with_options(
            NormalizedInput::new("application/json", b"{}".to_vec())?,
            Actor::new("alice")?,
            duration(60_000)?,
            ControlRequestOptions {
                revocation_key: Some("root-A".to_owned()),
                ..ControlRequestOptions::default()
            },
            &mut effect,
        ))?;
        let a = block_on(handler.approve(
            p.id(),
            ApprovalDecision::Approved,
            Actor::new("approver")?,
            duration(50_000)?,
        ))?;
        let g = block_on(handler.grant(a.id(), Actor::new("grantor")?, duration(40_000)?))?;
        let key = InteractionIdempotencyKey::new("k-pre")?;
        let owner = Actor::new("w")?;
        let err = {
            let mut fut = pin!(handler.execute(g.id(), key, owner, duration(5_000)?, &mut effect,));
            assert!(matches!(
                fut.as_mut()
                    .poll(&mut TaskContext::from_waker(noop_waker_ref())),
                Poll::Pending
            ));
            let _ = fence.revoke("root-A")?;
            let _ = send.send(());
            block_on(fut).err().ok_or("expected CONTROL_REVOKED")?
        };
        assert_eq!(err.code(), "CONTROL_REVOKED");
        assert_eq!(handler.store().inner.attempt_count(), 0);
        assert_eq!(effect.apply_calls, 0);
    }

    // Case 5: revoke between begin_attempt and apply -> settles NotApplied, 0 applies!
    {
        let (send, recv) = oneshot::channel();
        let fence = RevocationFence::new();
        let mut handler = AsyncControlledHandler::new(
            ControlInteractionRef::new("rev.op", "sha256:c")?,
            BetweenAttemptAndApplyStore {
                inner: InMemoryControlStore::default(),
                on_claim: Some(recv),
            },
            ManualClock::new(1_000),
            DeterministicIds::new("between-rev")?,
            AllowAll,
        )
        .with_revocation(fence.clone());
        let mut effect = AsyncDocEffect {
            apply_calls: 0,
            on_preflight: None,
        };
        let p = block_on(handler.request_with_options(
            NormalizedInput::new("application/json", b"{}".to_vec())?,
            Actor::new("alice")?,
            duration(60_000)?,
            ControlRequestOptions {
                request_idempotency_key: Some("cmd-race".to_owned()),
                revocation_key: Some("root-A".to_owned()),
                ..ControlRequestOptions::default()
            },
            &mut effect,
        ))?;
        let a = block_on(handler.approve(
            p.id(),
            ApprovalDecision::Approved,
            Actor::new("approver")?,
            duration(50_000)?,
        ))?;
        let g = block_on(handler.grant(a.id(), Actor::new("grantor")?, duration(40_000)?))?;
        let key = InteractionIdempotencyKey::new("k-between")?;
        let owner = Actor::new("w")?;
        let outcome = {
            let mut fut = pin!(handler.execute(g.id(), key, owner, duration(5_000)?, &mut effect,));
            assert!(matches!(
                fut.as_mut()
                    .poll(&mut TaskContext::from_waker(noop_waker_ref())),
                Poll::Pending
            ));
            let _ = fence.revoke("root-A")?;
            let _ = send.send(());
            block_on(fut)?
        };
        assert!(matches!(outcome, ControlOutcome::NotApplied(_)));
        assert_eq!(effect.apply_calls, 0);
        let tuple = RequestIdempotencyTuple::new(Actor::new("alice")?, "rev.op", "cmd-race")?;
        assert!(handler.store().inner.is_fenced(&tuple));
    }

    // Case 6: throwing / failing is_revoked predicate fails closed on both Binding and Control
    {
        let bound_err = match bind_with_revocation(
            &proj,
            &installed.installation,
            admit_all(),
            FallibleBindingRevocation(|_: &RevContext| Err::<bool, &str>("db down")),
        ) {
            BindResult::Bound(b) => b,
            BindResult::Unrealized(_) => return Err("bind failed".into()),
        };
        let ctx = RevContext::default();
        assert!(matches!(
            block_on(bound_err.binding.caller().call(
                &ctx,
                &handle,
                RootOp {
                    val: "x".to_owned()
                }
            )),
            Err(CallerError::Revoked)
        ));
        assert_eq!(ctx.dispatches.load(Ordering::SeqCst), 0);

        let mut ctrl_err = ControlledHandler::new(
            ControlInteractionRef::new("rev.op", "sha256:c")?,
            InMemoryControlStore::default(),
            ManualClock::new(1_000),
            DeterministicIds::new("fail")?,
            AllowAll,
        )
        .with_revocation(FallibleControlRevocation(|_: Option<&str>| {
            Err::<bool, &str>("arbiter unreachable")
        }));
        let mut effect = DocStateEffect::new(true);
        let err = ctrl_err
            .request_with_options(
                NormalizedInput::new("application/json", b"{}".to_vec())?,
                Actor::new("alice")?,
                duration(10_000)?,
                ControlRequestOptions {
                    revocation_key: Some("root-A".to_owned()),
                    ..ControlRequestOptions::default()
                },
                &mut effect,
            )
            .err()
            .ok_or("expected fail-closed")?;
        assert_eq!(err.code(), "CONTROL_REVOKED");
    }

    // Positive-active mode fails closed on unrecognized keys
    let pos = RevocationFence::positive_active();
    pos.activate("root-known")?;
    assert!(!pos.is_revoked(Some("root-known")));
    assert!(pos.is_revoked(Some("root-unknown")));
    assert!(pos.is_revoked(None));
    Ok(())
}

// =============================================================================
// 6. Terminal-Only Receipt Hash-Chaining (receipt-chain.json + InMemoryStore)
// =============================================================================

#[test]
fn receipt_chain_conformance_all_11_cases_and_golden_digest() -> Result<(), Box<dyn Error>> {
    let rc = receipt_chain_vector()?;
    let unchained: PortableReceipt = serde_json::from_value(rc["unchainedReceipt"].clone())?;
    assert_eq!(
        unchained.compute_digest()?,
        rc["unchainedReceiptDigest"]
            .as_str()
            .ok_or("golden digest")?
    );

    let mut link_map: BTreeMap<String, PortableReceipt> = BTreeMap::new();
    for (k, v) in rc["links"].as_object().ok_or("links object")? {
        link_map.insert(k.clone(), serde_json::from_value(v.clone())?);
    }

    let cases = rc["cases"].as_array().ok_or("cases")?;
    assert_eq!(cases.len(), 11);

    for case in cases {
        let name = case["name"].as_str().ok_or("name")?;
        let mut seq: Vec<PortableReceipt> = Vec::new();
        for key in case["sequence"].as_array().ok_or("sequence")? {
            let link_name = key.as_str().ok_or("link name")?;
            seq.push(link_map.get(link_name).ok_or("missing link")?.clone());
        }
        if let Some(mutate) = case.get("mutate") {
            let idx = usize::try_from(mutate["index"].as_u64().ok_or("index")?)?;
            let mut target_val = serde_json::to_value(&seq[idx])?;
            patch_json_object(&mut target_val, &mutate["patch"])?;
            seq[idx] = serde_json::from_value(target_val)?;
        }
        let anchor: Option<ReceiptChainAnchor> = if case["anchor"].is_null() {
            None
        } else {
            Some(serde_json::from_value(case["anchor"].clone())?)
        };
        let expected_valid = case["valid"].as_bool().ok_or("valid")?;
        let actual = verify_receipt_chain(&seq, anchor.as_ref());
        assert_eq!(
            actual.is_ok(),
            expected_valid,
            "receipt-chain case {name} failed: {actual:?}"
        );
    }

    // End-to-end InMemoryControlStore terminal-only receipt chaining:
    // Uncertain -> stays off chain; NotApplied -> stays off chain; Completed (incl reconciled) -> enters chain!
    let clock = ManualClock::new(1_000);
    let mut handler = ControlledHandler::new(
        ControlInteractionRef::new("todos.publish", "sha256:c")?,
        InMemoryControlStore::with_receipt_chaining(),
        clock.clone(),
        DeterministicIds::new("chain")?,
        AllowAll,
    );
    let mut effect = DocStateEffect::new(true);
    let proposal = handler.request(
        NormalizedInput::new("application/json", b"{}".to_vec())?,
        Actor::new("alice")?,
        duration(60_000)?,
    )?;
    let approval = handler.approve(
        proposal.id(),
        ApprovalDecision::Approved,
        Actor::new("approver")?,
        duration(50_000)?,
    )?;
    let grant = handler.grant(approval.id(), Actor::new("grantor")?, duration(40_000)?)?;

    // 1) Uncertain attempt must NOT enter chain
    effect.force_uncertain_apply = true;
    let first_outcome = handler.execute(
        grant.id(),
        InteractionIdempotencyKey::new("k-uncertain")?,
        Actor::new("w")?,
        duration(5_000)?,
        &mut effect,
    )?;
    let uncertain_id = match first_outcome {
        ControlOutcome::Uncertain {
            attempt_id,
            receipt: Some(uncertain_receipt),
            ..
        } => {
            assert_eq!(uncertain_receipt.sequence(), None);
            assert_eq!(uncertain_receipt.prev_receipt_digest(), None);
            assert_eq!(uncertain_receipt.receipt_digest(), None);
            attempt_id
        }
        other => return Err(format!("expected uncertain with receipt, got {other:?}").into()),
    };
    assert_eq!(handler.store().terminal_receipt_chain(), []);

    // 2) Reconcile that uncertain attempt to Completed -> sequence 1, prevReceiptDigest None!
    clock.advance(duration(6_000)?)?;
    effect.force_uncertain_apply = false;
    effect.reconcile_not_applied = false;
    let r1 = match handler.reconcile(
        &uncertain_id,
        Actor::new("rec")?,
        duration(5_000)?,
        &mut effect,
    )? {
        ControlOutcome::Completed(completed) => completed,
        other => return Err(format!("expected completed, got {other:?}").into()),
    };
    assert_eq!(r1.sequence(), Some(1));
    assert_eq!(r1.prev_receipt_digest(), None);
    assert!(r1.receipt_digest().is_some());

    // 3) NotApplied attempt must NOT enter chain
    effect.force_uncertain_apply = true;
    effect.reconcile_not_applied = true;
    let u2 = handler.execute(
        grant.id(),
        InteractionIdempotencyKey::new("k-na")?,
        Actor::new("w")?,
        duration(5_000)?,
        &mut effect,
    )?;
    let u2_id = match u2 {
        ControlOutcome::Uncertain { attempt_id, .. } => attempt_id,
        other => return Err(format!("expected uncertain, got {other:?}").into()),
    };
    clock.advance(duration(6_000)?)?;
    let na = match handler.reconcile(&u2_id, Actor::new("rec")?, duration(5_000)?, &mut effect)? {
        ControlOutcome::NotApplied(not_applied) => not_applied,
        other => return Err(format!("expected not-applied, got {other:?}").into()),
    };
    assert_eq!(na.sequence(), None);
    assert_eq!(handler.store().terminal_receipt_chain().len(), 1);

    // 4) Two more Completed executions -> sequences 2 & 3 chained!
    effect.force_uncertain_apply = false;
    for idx in 2..=3 {
        let out = handler.execute(
            grant.id(),
            InteractionIdempotencyKey::new(format!("k-done-{idx}"))?,
            Actor::new("w")?,
            duration(5_000)?,
            &mut effect,
        )?;
        assert!(matches!(out, ControlOutcome::Completed(_)));
    }
    let chain = handler.store().terminal_receipt_chain();
    assert_eq!(chain.len(), 3);
    assert_eq!(chain[0].sequence(), Some(1));
    assert_eq!(chain[0].prev_receipt_digest(), None);
    assert_eq!(chain[1].sequence(), Some(2));
    assert_eq!(chain[1].prev_receipt_digest(), chain[0].receipt_digest());
    assert_eq!(chain[2].sequence(), Some(3));
    assert_eq!(chain[2].prev_receipt_digest(), chain[1].receipt_digest());
    let head = handler.store().chain_head().ok_or("missing head")?;
    verify_receipt_chain(chain, Some(&head))?;
    // Tail truncation caught with head anchor
    assert!(verify_receipt_chain(&chain[..2], Some(&head)).is_err());
    Ok(())
}

// =============================================================================
// 7. End-to-End ControlledHandler -> RequestCapability -> CheckedHandoff (B4/B5)
// =============================================================================

struct ControlledPublishState {
    handler: ControlledHandler<
        InMemoryControlStore,
        ManualClock,
        DeterministicIds,
        AllowAll,
        RevocationFence,
    >,
    effect: DocStateEffect,
    revocation_key: String,
    actor: Actor,
    lifetime: DurationMillis,
}

struct ControlledPublishRequest(Arc<Mutex<ControlledPublishState>>);

impl RequestCapability<PublishDoc, ()> for ControlledPublishRequest {
    async fn request<'a>(
        &'a self,
        ctx: &'a (),
        input: PublishDoc,
    ) -> Result<Value, RequestCapabilityFault> {
        self.request_with_meta(ctx, input, None).await
    }

    async fn request_with_meta<'a>(
        &'a self,
        (): &'a (),
        input: PublishDoc,
        request_meta: Option<&'a HandoffRequestMeta>,
    ) -> Result<Value, RequestCapabilityFault> {
        let mut guard = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let state = &mut *guard;
        let bytes = serde_json::to_vec(&input).map_err(|_| RequestCapabilityFault::Unavailable)?;
        let normalized = NormalizedInput::new("application/json", bytes)
            .map_err(RequestCapabilityFault::from)?;
        let options = ControlRequestOptions {
            request_idempotency_key: request_meta
                .and_then(HandoffRequestMeta::idempotency_key)
                .map(str::to_owned),
            preconditions: request_meta.and_then(|meta| meta.preconditions().cloned()),
            revocation_key: Some(state.revocation_key.clone()),
            ..ControlRequestOptions::default()
        };
        let actor = state.actor.clone();
        let lifetime = state.lifetime;
        let proposal = state
            .handler
            .request_with_options(normalized, actor, lifetime, options, &mut state.effect)
            .map_err(RequestCapabilityFault::from)?;
        Ok(json!({
            "proposalId": proposal.id().as_str(),
            "doc": input.doc_id
        }))
    }
}

struct MetaInspectCoordinator {
    seen_meta: Mutex<Vec<Option<HandoffRequestMeta>>>,
}

impl InvocationCoordinator<()> for MetaInspectCoordinator {
    fn coordinate<'a>(
        &'a self,
        invocation: CoordinatedInvocation<'a, ()>,
        proceed: InvocationContinuation<'a>,
    ) -> CoordinationFuture<'a> {
        self.seen_meta
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(invocation.request_meta().cloned());
        proceed.proceed()
    }
}

struct CoordWrapper(Arc<MetaInspectCoordinator>);
impl InvocationCoordinator<()> for CoordWrapper {
    fn coordinate<'a>(
        &'a self,
        inv: CoordinatedInvocation<'a, ()>,
        proceed: InvocationContinuation<'a>,
    ) -> CoordinationFuture<'a> {
        self.0.coordinate(inv, proceed)
    }
}

#[test]
fn controlled_handoff_request_meta_and_fault_causes_e2e() -> Result<(), Box<dyn Error>> {
    let fence = RevocationFence::new();
    let clock = ManualClock::new(1_000);
    let mut effect = DocStateEffect::new(true);
    effect.docs.insert("doc-1".to_owned(), 3);
    effect.force_uncertain_apply = true;
    effect.reconcile_not_applied = true;

    let ctrl = ControlledHandler::new(
        ControlInteractionRef::new("docs.publish", "sha256:publish")?,
        InMemoryControlStore::default(),
        clock.clone(),
        DeterministicIds::new("e2e")?,
        AllowAll,
    )
    .with_revocation(fence.clone());

    let shared = Arc::new(Mutex::new(ControlledPublishState {
        handler: ctrl,
        effect,
        revocation_key: "root-A".to_owned(),
        actor: Actor::new("caller-1")?,
        lifetime: duration(60_000)?,
    }));

    let op = compile_interaction::<PublishDoc>()?;
    let proj = project([select("publish", &op, ProjectionModes::Request)?])?;
    let request_id = RequestIdentity::new(
        RequestControlDigest::parse(format!("sha256:{}", "4".repeat(64)))?,
        PortableSchema::of_type(boundary_core::SchemaType::Object),
    );
    let inst = install(
        InstallationId::new("inst:e2e:1")?,
        [identified_request_realization(
            &op,
            RealizationId::new("rel:e2e:req")?,
            request_id,
            ControlledPublishRequest(Arc::clone(&shared)),
        )],
    )?;
    let bound = match bind(&proj, &inst.installation, admit_all()) {
        BindResult::Bound(b) => b,
        BindResult::Unrealized(_) => return Err("failed to bind e2e".into()),
    };
    let coordinator = Arc::new(MetaInspectCoordinator {
        seen_meta: Mutex::new(Vec::new()),
    });
    let coordinated = coordinate_binding(*bound, CoordWrapper(Arc::clone(&coordinator)))?;
    let handoff = checked_handoff(&coordinated.binding);
    let manifest = coordinated.binding.manifest();

    // 1) Valid requestMeta (idempotencyKey + preconditions) reaches Control and creates proposal;
    //    exact replay returns the same proposalId without re-running Plan precondition check.
    let meta = HandoffRequestMeta::new(
        Some("cmd-e2e-1".to_owned()),
        Some(json!({ "docId": "doc-1", "expectedRevision": 3 })),
    )?;
    let inv1 = HandoffInvocation::new_with_request_meta(
        manifest,
        op.interaction_id(),
        boundary_core::lifecycle::InteractionMode::Request,
        json!({ "docId": "doc-1" }),
        meta.clone(),
    )?;
    let out1 = block_on(handoff.invoke(inv1.clone(), &()))?;
    assert_eq!(out1.certainty(), InvocationCertainty::NotStarted);
    let pid1 = match out1.result() {
        HandoffResult::Proposed { proposal } => proposal["proposalId"]
            .as_str()
            .ok_or("proposalId")?
            .to_owned(),
        other => return Err(format!("expected Proposed, got {other:?}").into()),
    };
    let out_replay = block_on(handoff.invoke(inv1, &()))?;
    let pid_replay = match out_replay.result() {
        HandoffResult::Proposed { proposal } => proposal["proposalId"]
            .as_str()
            .ok_or("proposalId")?
            .to_owned(),
        other => return Err(format!("expected Proposed replay, got {other:?}").into()),
    };
    assert_eq!(pid1, pid_replay);
    {
        let guard = shared
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert_eq!(guard.handler.store().proposal_count(), 1);
        assert_eq!(guard.effect.plan_calls, 1);
    }
    assert_eq!(
        coordinator
            .seen_meta
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .first()
            .and_then(Option::as_ref),
        Some(&meta)
    );

    // 2) Same idempotencyKey with different input -> IdempotencyConflict (NotStarted)
    let inv_conflict = HandoffInvocation::new_with_request_meta(
        manifest,
        op.interaction_id(),
        boundary_core::lifecycle::InteractionMode::Request,
        json!({ "docId": "doc-2" }),
        meta,
    )?;
    let out_conflict = block_on(handoff.invoke(inv_conflict, &()))?;
    assert_eq!(out_conflict.certainty(), InvocationCertainty::NotStarted);
    assert!(matches!(
        out_conflict.result(),
        HandoffResult::Fault {
            cause: HandoffFaultCause::IdempotencyConflict,
            ..
        }
    ));

    // 3) Stale preconditions -> PreconditionFailed (NotStarted)
    let stale_meta = HandoffRequestMeta::new(
        Some("cmd-e2e-stale".to_owned()),
        Some(json!({ "docId": "doc-1", "expectedRevision": 99 })),
    )?;
    let inv_stale = HandoffInvocation::new_with_request_meta(
        manifest,
        op.interaction_id(),
        boundary_core::lifecycle::InteractionMode::Request,
        json!({ "docId": "doc-1" }),
        stale_meta,
    )?;
    let out_stale = block_on(handoff.invoke(inv_stale, &()))?;
    assert_eq!(out_stale.certainty(), InvocationCertainty::NotStarted);
    assert!(matches!(
        out_stale.result(),
        HandoffResult::Fault {
            cause: HandoffFaultCause::PreconditionFailed,
            ..
        }
    ));

    // 4) Settled NotApplied -> notAppliedFence -> IdempotencyFenced (NotStarted)
    let fence_meta = HandoffRequestMeta::new(Some("cmd-e2e-fence".to_owned()), None)?;
    let inv_fence = HandoffInvocation::new_with_request_meta(
        manifest,
        op.interaction_id(),
        boundary_core::lifecycle::InteractionMode::Request,
        json!({ "docId": "doc-1" }),
        fence_meta,
    )?;
    let out_fence_setup = block_on(handoff.invoke(inv_fence.clone(), &()))?;
    let fence_pid = match out_fence_setup.result() {
        HandoffResult::Proposed { proposal } => {
            ProposalId::new(proposal["proposalId"].as_str().ok_or("proposalId")?)?
        }
        other => return Err(format!("expected Proposed, got {other:?}").into()),
    };
    {
        let mut guard = shared
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let state = &mut *guard;
        let approval = state.handler.approve(
            &fence_pid,
            ApprovalDecision::Approved,
            Actor::new("approver")?,
            duration(50_000)?,
        )?;
        let grant =
            state
                .handler
                .grant(approval.id(), Actor::new("grantor")?, duration(40_000)?)?;
        let uncertain = state.handler.execute(
            grant.id(),
            InteractionIdempotencyKey::new("exec-e2e-fence")?,
            Actor::new("worker")?,
            duration(5_000)?,
            &mut state.effect,
        )?;
        let attempt_id = match uncertain {
            ControlOutcome::Uncertain { attempt_id, .. } => attempt_id,
            other => return Err(format!("expected uncertain, got {other:?}").into()),
        };
        clock.advance(duration(6_000)?)?;
        let settled = state.handler.reconcile(
            &attempt_id,
            Actor::new("reconciler")?,
            duration(5_000)?,
            &mut state.effect,
        )?;
        assert!(matches!(settled, ControlOutcome::NotApplied(_)));
    }
    let out_fenced = block_on(handoff.invoke(inv_fence, &()))?;
    assert_eq!(out_fenced.certainty(), InvocationCertainty::NotStarted);
    assert!(matches!(
        out_fenced.result(),
        HandoffResult::Fault {
            cause: HandoffFaultCause::IdempotencyFenced,
            ..
        }
    ));

    // 5) Control revocation -> Revoked (NotStarted)
    let _ = fence.revoke("root-A")?;
    let rev_meta = HandoffRequestMeta::new(Some("cmd-e2e-rev".to_owned()), None)?;
    let inv_rev = HandoffInvocation::new_with_request_meta(
        manifest,
        op.interaction_id(),
        boundary_core::lifecycle::InteractionMode::Request,
        json!({ "docId": "doc-1" }),
        rev_meta,
    )?;
    let out_rev = block_on(handoff.invoke(inv_rev, &()))?;
    assert_eq!(out_rev.certainty(), InvocationCertainty::NotStarted);
    assert!(matches!(
        out_rev.result(),
        HandoffResult::Fault {
            cause: HandoffFaultCause::Revoked,
            ..
        }
    ));
    Ok(())
}

// =============================================================================
// 8. Fail-Closed Default Stores & Fence Write Error Propagation (B6)
// =============================================================================

#[derive(Debug)]
struct MinimalStoreError(&'static str);
impl std::fmt::Display for MinimalStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl Error for MinimalStoreError {}

#[derive(Default)]
struct MinimalUnsupportedStore {
    proposals: HashMap<ProposalId, ProposalRecord>,
    approvals: HashMap<ApprovalId, ApprovalRecord>,
    grants: HashMap<GrantId, GrantRecord>,
    attempts: HashMap<AttemptId, AttemptRecord>,
    keys: HashMap<(ControlInteractionRef, InteractionIdempotencyKey), AttemptId>,
    leases: HashMap<AttemptId, LeaseRecord>,
    receipts: HashMap<AttemptId, ReceiptRecord>,
}

impl AuthorityStore for MinimalUnsupportedStore {
    type Error = MinimalStoreError;
    fn insert_proposal(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, Self::Error> {
        if let Some(existing) = self.proposals.get(record.id()) {
            return Ok(StoreInsert::Existing(existing.clone()));
        }
        self.proposals.insert(record.id().clone(), record);
        Ok(StoreInsert::Inserted)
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
}

impl ExecutionJournal for MinimalUnsupportedStore {
    type Error = MinimalStoreError;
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
        let lease = LeaseRecord::new(
            request.lease_id().clone(),
            request.attempt_id().clone(),
            request.claim_id().clone(),
            request.owner().clone(),
            request.now(),
            request.expires_at(),
            boundary_core::control::FenceToken::new(1).map_err(|_| MinimalStoreError("fence"))?,
        )
        .map_err(|_| MinimalStoreError("lease"))?;
        self.leases
            .insert(request.attempt_id().clone(), lease.clone());
        Ok(LeaseClaim::Acquired(lease))
    }
    fn receipt(&self, attempt_id: &AttemptId) -> Result<Option<ReceiptRecord>, Self::Error> {
        Ok(self.receipts.get(attempt_id).cloned())
    }
    fn commit_receipt(
        &mut self,
        _expected: Option<&ReceiptId>,
        _lease: &LeaseRecord,
        receipt: ReceiptRecord,
    ) -> Result<CommitReceipt, Self::Error> {
        self.receipts
            .insert(receipt.attempt_id().clone(), receipt.clone());
        Ok(CommitReceipt::Committed(receipt))
    }
}

impl AsyncAuthorityStore for MinimalUnsupportedStore {
    type Error = MinimalStoreError;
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
}

impl AsyncExecutionJournal for MinimalUnsupportedStore {
    type Error = MinimalStoreError;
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
}

struct FailingFenceStore {
    inner: InMemoryControlStore,
    fail_fence_write: bool,
}

impl AuthorityStore for FailingFenceStore {
    type Error = boundary_core::control::TestUtilError;
    fn insert_proposal(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, Self::Error> {
        AuthorityStore::insert_proposal(&mut self.inner, record)
    }
    fn proposal(&self, id: &ProposalId) -> Result<Option<ProposalRecord>, Self::Error> {
        AuthorityStore::proposal(&self.inner, id)
    }
    fn insert_approval(
        &mut self,
        record: ApprovalRecord,
    ) -> Result<StoreInsert<ApprovalRecord>, Self::Error> {
        AuthorityStore::insert_approval(&mut self.inner, record)
    }
    fn approval(&self, id: &ApprovalId) -> Result<Option<ApprovalRecord>, Self::Error> {
        AuthorityStore::approval(&self.inner, id)
    }
    fn insert_grant(
        &mut self,
        record: GrantRecord,
    ) -> Result<StoreInsert<GrantRecord>, Self::Error> {
        AuthorityStore::insert_grant(&mut self.inner, record)
    }
    fn grant(&self, id: &GrantId) -> Result<Option<GrantRecord>, Self::Error> {
        AuthorityStore::grant(&self.inner, id)
    }
    fn proposal_by_idempotency_key(
        &self,
        tuple: &RequestIdempotencyTuple,
    ) -> Result<Option<ProposalRecord>, ControlError> {
        AuthorityStore::proposal_by_idempotency_key(&self.inner, tuple)
    }
    fn insert_proposal_idempotent(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, ControlError> {
        AuthorityStore::insert_proposal_idempotent(&mut self.inner, record)
    }
    fn is_not_applied_fenced(&self, tuple: &RequestIdempotencyTuple) -> Result<bool, ControlError> {
        AuthorityStore::is_not_applied_fenced(&self.inner, tuple)
    }
    fn record_not_applied_fence(
        &mut self,
        tuple: RequestIdempotencyTuple,
    ) -> Result<(), ControlError> {
        if self.fail_fence_write {
            return Err(ControlError::Store(
                "simulated fence write failure".to_owned(),
            ));
        }
        AuthorityStore::record_not_applied_fence(&mut self.inner, tuple)
    }
}

impl ExecutionJournal for FailingFenceStore {
    type Error = boundary_core::control::TestUtilError;
    fn begin_attempt(&mut self, attempt: AttemptRecord) -> Result<BeginAttempt, Self::Error> {
        ExecutionJournal::begin_attempt(&mut self.inner, attempt)
    }
    fn attempt(&self, attempt_id: &AttemptId) -> Result<Option<AttemptRecord>, Self::Error> {
        ExecutionJournal::attempt(&self.inner, attempt_id)
    }
    fn claim_lease(&mut self, request: LeaseRequest) -> Result<LeaseClaim, Self::Error> {
        ExecutionJournal::claim_lease(&mut self.inner, request)
    }
    fn receipt(&self, attempt_id: &AttemptId) -> Result<Option<ReceiptRecord>, Self::Error> {
        ExecutionJournal::receipt(&self.inner, attempt_id)
    }
    fn commit_receipt(
        &mut self,
        expected: Option<&ReceiptId>,
        lease: &LeaseRecord,
        receipt: ReceiptRecord,
    ) -> Result<CommitReceipt, Self::Error> {
        ExecutionJournal::commit_receipt(&mut self.inner, expected, lease, receipt)
    }
    fn attempt_by_key(
        &self,
        interaction: &ControlInteractionRef,
        idempotency_key: &InteractionIdempotencyKey,
    ) -> Result<Option<AttemptRecord>, ControlError> {
        ExecutionJournal::attempt_by_key(&self.inner, interaction, idempotency_key)
    }
    fn in_flight_attempts_for_revocation_key(
        &self,
        revocation_key: &str,
    ) -> Result<Vec<AttemptId>, ControlError> {
        ExecutionJournal::in_flight_attempts_for_revocation_key(&self.inner, revocation_key)
    }
}

impl AsyncAuthorityStore for FailingFenceStore {
    type Error = boundary_core::control::TestUtilError;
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

impl AsyncExecutionJournal for FailingFenceStore {
    type Error = boundary_core::control::TestUtilError;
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

struct AsyncNotAppliedEffect;
impl AsyncControlledEffect for AsyncNotAppliedEffect {
    type ApplyError = ControlFault;
    type VerifyError = ControlFault;
    type ReconcileError = ControlFault;
    fn apply<'a>(
        &'a mut self,
        _: &'a NormalizedInput,
        _: ApplyPermit,
    ) -> impl Future<Output = Result<ApplyResult, ApplyFailure<Self::ApplyError>>> + Send + 'a {
        std::future::ready(Err(ApplyFailure::NotApplied(
            ControlFault::new("rejected", "no").unwrap_or_else(|_| unreachable!()),
        )))
    }
    fn verify<'a>(
        &'a mut self,
        _: &'a NormalizedInput,
        _: &'a ApplyResult,
    ) -> impl Future<Output = Result<Verification, Self::VerifyError>> + Send + 'a {
        std::future::ready(Ok(Verification::Completed))
    }
    fn reconcile<'a>(
        &'a mut self,
        _: &'a NormalizedInput,
        _: ReconcileContext<'a>,
    ) -> impl Future<Output = Result<Reconciliation, Self::ReconcileError>> + Send + 'a {
        std::future::ready(Ok(Reconciliation::Uncertain(
            ControlFault::new("u", "u").unwrap_or_else(|_| unreachable!()),
        )))
    }
}

#[test]
fn fail_closed_stores_and_fence_write_propagation() -> Result<(), Box<dyn Error>> {
    // 1. Unsupported sync store succeeds without idempotencyKey, fails closed with idempotencyKey
    let mut sync_handler = ControlledHandler::new(
        ControlInteractionRef::new("docs.publish", "sha256:c")?,
        MinimalUnsupportedStore::default(),
        ManualClock::new(1_000),
        DeterministicIds::new("min-sync")?,
        AllowAll,
    );
    let mut effect = DocStateEffect::new(true);
    let no_key = sync_handler.request_with_options(
        NormalizedInput::new("application/json", b"{}".to_vec())?,
        Actor::new("alice")?,
        duration(10_000)?,
        ControlRequestOptions::default(),
        &mut effect,
    )?;
    assert!(no_key.request_idempotency_key().is_none());

    let with_key = sync_handler.request_with_options(
        NormalizedInput::new("application/json", b"{}".to_vec())?,
        Actor::new("alice")?,
        duration(10_000)?,
        ControlRequestOptions {
            request_idempotency_key: Some("k-1".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut effect,
    );
    assert!(matches!(with_key, Err(ControlError::Store(_))));

    let approval = sync_handler.approve(
        no_key.id(),
        ApprovalDecision::Approved,
        Actor::new("approver")?,
        duration(9_000)?,
    )?;
    let grant = sync_handler.grant(approval.id(), Actor::new("grantor")?, duration(8_000)?)?;
    let exec_err = sync_handler.execute(
        grant.id(),
        InteractionIdempotencyKey::new("exec-min")?,
        Actor::new("worker")?,
        duration(5_000)?,
        &mut effect,
    );
    assert!(matches!(exec_err, Err(ControlError::Store(_))));
    let fence = RevocationFence::new();
    assert!(matches!(
        fence.revoke_against_journal("root-A", sync_handler.store()),
        Err(ControlError::Store(_))
    ));

    // 2. Unsupported async store succeeds without idempotencyKey, fails closed with idempotencyKey
    let mut async_handler = AsyncControlledHandler::new(
        ControlInteractionRef::new("docs.publish", "sha256:c")?,
        MinimalUnsupportedStore::default(),
        ManualClock::new(1_000),
        DeterministicIds::new("min-async")?,
        AllowAll,
    );
    let mut async_effect = AsyncDocEffect {
        apply_calls: 0,
        on_preflight: None,
    };
    let async_no_key = block_on(async_handler.request_with_options(
        NormalizedInput::new("application/json", b"{}".to_vec())?,
        Actor::new("alice")?,
        duration(10_000)?,
        ControlRequestOptions::default(),
        &mut async_effect,
    ))?;
    assert!(async_no_key.request_idempotency_key().is_none());
    let async_with_key = block_on(async_handler.request_with_options(
        NormalizedInput::new("application/json", b"{}".to_vec())?,
        Actor::new("alice")?,
        duration(10_000)?,
        ControlRequestOptions {
            request_idempotency_key: Some("k-1".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut async_effect,
    ));
    assert!(matches!(async_with_key, Err(ControlError::Store(_))));

    // 3. Failing record_not_applied_fence propagates StoreError instead of silently returning NotApplied
    for is_async in [false, true] {
        let clock = ManualClock::new(1_000);
        let store = FailingFenceStore {
            inner: InMemoryControlStore::default(),
            fail_fence_write: true,
        };
        if is_async {
            let mut h2 = AsyncControlledHandler::new(
                ControlInteractionRef::new("ledger.debit", "sha256:c")?,
                store,
                clock,
                DeterministicIds::new("ff-async-2")?,
                AllowAll,
            );
            let mut na_eff = AsyncNotAppliedEffect;
            let p2 = block_on(h2.request_with_options(
                NormalizedInput::new("application/json", b"{}".to_vec())?,
                Actor::new("alice")?,
                duration(60_000)?,
                ControlRequestOptions {
                    request_idempotency_key: Some("cmd-ff-2".to_owned()),
                    ..ControlRequestOptions::default()
                },
                &mut na_eff,
            ))?;
            let a2 = block_on(h2.approve(
                p2.id(),
                ApprovalDecision::Approved,
                Actor::new("approver")?,
                duration(50_000)?,
            ))?;
            let g2 = block_on(h2.grant(a2.id(), Actor::new("grantor")?, duration(40_000)?))?;
            let exec_err = block_on(h2.execute(
                g2.id(),
                InteractionIdempotencyKey::new("exec-ff-2")?,
                Actor::new("worker")?,
                duration(5_000)?,
                &mut na_eff,
            ));
            assert!(
                matches!(exec_err, Err(ControlError::Store(_))),
                "async fence failure must propagate instead of returning NotApplied"
            );
        } else {
            let mut h = ControlledHandler::new(
                ControlInteractionRef::new("ledger.debit", "sha256:c")?,
                store,
                clock.clone(),
                DeterministicIds::new("ff-sync")?,
                AllowAll,
            );
            let mut eff = DocStateEffect::new(true);
            eff.force_uncertain_apply = true;
            eff.reconcile_not_applied = true;
            let p = h.request_with_options(
                NormalizedInput::new("application/json", b"{}".to_vec())?,
                Actor::new("alice")?,
                duration(60_000)?,
                ControlRequestOptions {
                    request_idempotency_key: Some("cmd-ff".to_owned()),
                    ..ControlRequestOptions::default()
                },
                &mut eff,
            )?;
            let a = h.approve(
                p.id(),
                ApprovalDecision::Approved,
                Actor::new("approver")?,
                duration(50_000)?,
            )?;
            let g = h.grant(a.id(), Actor::new("grantor")?, duration(40_000)?)?;
            let uncertain = h.execute(
                g.id(),
                InteractionIdempotencyKey::new("exec-ff")?,
                Actor::new("worker")?,
                duration(5_000)?,
                &mut eff,
            )?;
            let attempt_id = match uncertain {
                ControlOutcome::Uncertain { attempt_id, .. } => attempt_id,
                other => return Err(format!("expected uncertain, got {other:?}").into()),
            };
            clock.advance(duration(6_000)?)?;
            let rec_err = h.reconcile(
                &attempt_id,
                Actor::new("reconciler")?,
                duration(5_000)?,
                &mut eff,
            );
            assert!(
                matches!(rec_err, Err(ControlError::Store(_))),
                "sync fence failure must propagate instead of returning NotApplied"
            );
            // Retry while still failing fence write must also fail closed
            let replay_err = h.reconcile(
                &attempt_id,
                Actor::new("reconciler")?,
                duration(5_000)?,
                &mut eff,
            );
            assert!(matches!(replay_err, Err(ControlError::Store(_))));
            // Once fence write recovers, reconcile completes cleanly
            h.store_mut().fail_fence_write = false;
            let ok = h.reconcile(
                &attempt_id,
                Actor::new("reconciler")?,
                duration(5_000)?,
                &mut eff,
            )?;
            assert!(matches!(ok, ControlOutcome::NotApplied(_)));
        }
    }
    Ok(())
}

// =============================================================================
// 9. Polish #9a (requested_by on Existing), #9b (proposal/approval liveness),
//    and #8d (Async W5 + W6 conformance)
// =============================================================================

struct MutableStore {
    inner: InMemoryControlStore,
    override_proposal: Option<ProposalRecord>,
}

impl AuthorityStore for MutableStore {
    type Error = boundary_core::control::TestUtilError;
    fn insert_proposal(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, Self::Error> {
        AuthorityStore::insert_proposal(&mut self.inner, record)
    }
    fn proposal(&self, id: &ProposalId) -> Result<Option<ProposalRecord>, Self::Error> {
        if let Some(p) = &self.override_proposal
            && p.id() == id
        {
            return Ok(Some(p.clone()));
        }
        AuthorityStore::proposal(&self.inner, id)
    }
    fn insert_approval(
        &mut self,
        record: ApprovalRecord,
    ) -> Result<StoreInsert<ApprovalRecord>, Self::Error> {
        AuthorityStore::insert_approval(&mut self.inner, record)
    }
    fn approval(&self, id: &ApprovalId) -> Result<Option<ApprovalRecord>, Self::Error> {
        AuthorityStore::approval(&self.inner, id)
    }
    fn insert_grant(
        &mut self,
        record: GrantRecord,
    ) -> Result<StoreInsert<GrantRecord>, Self::Error> {
        AuthorityStore::insert_grant(&mut self.inner, record)
    }
    fn grant(&self, id: &GrantId) -> Result<Option<GrantRecord>, Self::Error> {
        AuthorityStore::grant(&self.inner, id)
    }
    fn proposal_by_idempotency_key(
        &self,
        tuple: &RequestIdempotencyTuple,
    ) -> Result<Option<ProposalRecord>, ControlError> {
        AuthorityStore::proposal_by_idempotency_key(&self.inner, tuple)
    }
    fn insert_proposal_idempotent(
        &mut self,
        record: ProposalRecord,
    ) -> Result<StoreInsert<ProposalRecord>, ControlError> {
        AuthorityStore::insert_proposal_idempotent(&mut self.inner, record)
    }
    fn is_not_applied_fenced(&self, tuple: &RequestIdempotencyTuple) -> Result<bool, ControlError> {
        AuthorityStore::is_not_applied_fenced(&self.inner, tuple)
    }
    fn record_not_applied_fence(
        &mut self,
        tuple: RequestIdempotencyTuple,
    ) -> Result<(), ControlError> {
        AuthorityStore::record_not_applied_fence(&mut self.inner, tuple)
    }
}

impl ExecutionJournal for MutableStore {
    type Error = boundary_core::control::TestUtilError;
    fn begin_attempt(&mut self, attempt: AttemptRecord) -> Result<BeginAttempt, Self::Error> {
        ExecutionJournal::begin_attempt(&mut self.inner, attempt)
    }
    fn attempt(&self, attempt_id: &AttemptId) -> Result<Option<AttemptRecord>, Self::Error> {
        ExecutionJournal::attempt(&self.inner, attempt_id)
    }
    fn claim_lease(&mut self, request: LeaseRequest) -> Result<LeaseClaim, Self::Error> {
        ExecutionJournal::claim_lease(&mut self.inner, request)
    }
    fn receipt(&self, attempt_id: &AttemptId) -> Result<Option<ReceiptRecord>, Self::Error> {
        ExecutionJournal::receipt(&self.inner, attempt_id)
    }
    fn commit_receipt(
        &mut self,
        expected: Option<&ReceiptId>,
        lease: &LeaseRecord,
        receipt: ReceiptRecord,
    ) -> Result<CommitReceipt, Self::Error> {
        ExecutionJournal::commit_receipt(&mut self.inner, expected, lease, receipt)
    }
    fn attempt_by_key(
        &self,
        interaction: &ControlInteractionRef,
        idempotency_key: &InteractionIdempotencyKey,
    ) -> Result<Option<AttemptRecord>, ControlError> {
        ExecutionJournal::attempt_by_key(&self.inner, interaction, idempotency_key)
    }
    fn in_flight_attempts_for_revocation_key(
        &self,
        revocation_key: &str,
    ) -> Result<Vec<AttemptId>, ControlError> {
        ExecutionJournal::in_flight_attempts_for_revocation_key(&self.inner, revocation_key)
    }
}

#[test]
fn polish_9a_9b_requested_by_collision_and_authority_liveness_on_execute()
-> Result<(), Box<dyn Error>> {
    // #9a: ProposalId collision with different requested_by on StoreInsert::Existing must conflict
    let mut handler = ControlledHandler::new(
        ControlInteractionRef::new("docs.publish", "sha256:c")?,
        InMemoryControlStore::default(),
        ManualClock::new(1_000),
        DeterministicIds::new("p9a")?,
        AllowAll,
    );
    let mut effect = DocStateEffect::new(true);
    let shared_pid = ProposalId::new("shared-pid-1")?;
    let input = NormalizedInput::new("application/json", b"{}".to_vec())?;
    let _ = handler.request_with_options(
        input.clone(),
        Actor::new("alice")?,
        duration(60_000)?,
        ControlRequestOptions {
            proposal_id: Some(shared_pid.clone()),
            request_idempotency_key: Some("key-alice".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut effect,
    )?;
    let err = handler
        .request_with_options(
            input,
            Actor::new("bob")?,
            duration(60_000)?,
            ControlRequestOptions {
                proposal_id: Some(shared_pid),
                request_idempotency_key: Some("key-bob".to_owned()),
                ..ControlRequestOptions::default()
            },
            &mut effect,
        )
        .err()
        .ok_or("expected requested_by mismatch conflict")?;
    assert_eq!(err.code(), "CONTROL_IDEMPOTENCY_CONFLICT");

    // #9b: Expired proposal rejected on execute even if grant itself has a later expires_at
    let clock = ManualClock::new(1_000);
    let interaction_ref = ControlInteractionRef::new("docs.publish", "sha256:c")?;
    let store = MutableStore {
        inner: InMemoryControlStore::default(),
        override_proposal: None,
    };
    let mut h_exp = ControlledHandler::new(
        interaction_ref.clone(),
        store,
        clock.clone(),
        DeterministicIds::new("p9b")?,
        AllowAll,
    );
    let p = h_exp.request(
        NormalizedInput::new("application/json", b"{}".to_vec())?,
        Actor::new("alice")?,
        duration(50_000)?,
    )?;
    let a = h_exp.approve(
        p.id(),
        ApprovalDecision::Approved,
        Actor::new("approver")?,
        duration(50_000)?,
    )?;
    let g = h_exp.grant(a.id(), Actor::new("grantor")?, duration(50_000)?)?;
    // Replace proposal in store view with an already-expired proposal (expires_at = 1_500)
    // while grant remains live until 51_000, and advance clock to 2_000.
    let mut expired_json = serde_json::to_value(&p)?;
    patch_json_object(&mut expired_json, &json!({ "expires_at": 1_500 }))?;
    let expired_proposal: ProposalRecord = serde_json::from_value(expired_json)?;
    h_exp.store_mut().override_proposal = Some(expired_proposal);
    clock.advance(duration(1_000)?)?;
    let exec_err = h_exp
        .execute(
            g.id(),
            InteractionIdempotencyKey::new("exec-exp-prop")?,
            Actor::new("worker")?,
            duration(5_000)?,
            &mut effect,
        )
        .err()
        .ok_or("expected expired proposal error on execute")?;
    assert_eq!(exec_err.code(), "CONTROL_EXPIRED_GRANT");
    assert_eq!(effect.apply_calls, 0);

    // Also verify async handler #9a requested_by collision on StoreInsert::Existing
    let mut async_h = AsyncControlledHandler::new(
        ControlInteractionRef::new("docs.publish", "sha256:c")?,
        InMemoryControlStore::default(),
        ManualClock::new(1_000),
        DeterministicIds::new("ap9a")?,
        AllowAll,
    );
    let mut async_eff = AsyncDocEffect {
        apply_calls: 0,
        on_preflight: None,
    };
    let shared_async_pid = ProposalId::new("shared-async-pid-1")?;
    let async_input = NormalizedInput::new("application/json", b"{}".to_vec())?;
    let _ = block_on(async_h.request_with_options(
        async_input.clone(),
        Actor::new("alice")?,
        duration(60_000)?,
        ControlRequestOptions {
            proposal_id: Some(shared_async_pid.clone()),
            request_idempotency_key: Some("key-alice".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut async_eff,
    ))?;
    let async_err = block_on(async_h.request_with_options(
        async_input,
        Actor::new("bob")?,
        duration(60_000)?,
        ControlRequestOptions {
            proposal_id: Some(shared_async_pid),
            request_idempotency_key: Some("key-bob".to_owned()),
            ..ControlRequestOptions::default()
        },
        &mut async_eff,
    ))
    .err()
    .ok_or("expected async requested_by mismatch conflict")?;
    assert_eq!(async_err.code(), "CONTROL_IDEMPOTENCY_CONFLICT");
    Ok(())
}

struct AsyncRecordingPolicy {
    allow_request: AtomicBool,
    request_checks: AtomicUsize,
}
impl AsyncControlPolicy for AsyncRecordingPolicy {
    type Error = PolicyDenied;
    fn request<'a>(
        &'a self,
        _: &'a ProposalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        self.request_checks.fetch_add(1, Ordering::SeqCst);
        let ok = self.allow_request.load(Ordering::SeqCst);
        std::future::ready(if ok {
            Ok(())
        } else {
            Err(PolicyDenied("request denied"))
        })
    }
    fn approve<'a>(
        &'a self,
        _: &'a ProposalRecord,
        _: &'a ApprovalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
    fn grant<'a>(
        &'a self,
        _: &'a ProposalRecord,
        _: &'a ApprovalRecord,
        _: &'a GrantRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
    fn execute<'a>(
        &'a self,
        _: &'a ProposalRecord,
        _: &'a GrantRecord,
        _: &'a Actor,
        _: &'a InteractionIdempotencyKey,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
    fn reconcile<'a>(
        &'a self,
        _: &'a AttemptRecord,
        _: Option<&'a ReceiptRecord>,
        _: &'a Actor,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        std::future::ready(Ok(()))
    }
}

struct SharedAsyncPolicy(Arc<AsyncRecordingPolicy>);
impl AsyncControlPolicy for SharedAsyncPolicy {
    type Error = PolicyDenied;
    fn request<'a>(
        &'a self,
        p: &'a ProposalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        self.0.request(p)
    }
    fn approve<'a>(
        &'a self,
        p: &'a ProposalRecord,
        a: &'a ApprovalRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        self.0.approve(p, a)
    }
    fn grant<'a>(
        &'a self,
        p: &'a ProposalRecord,
        a: &'a ApprovalRecord,
        g: &'a GrantRecord,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        self.0.grant(p, a, g)
    }
    fn execute<'a>(
        &'a self,
        p: &'a ProposalRecord,
        g: &'a GrantRecord,
        o: &'a Actor,
        k: &'a InteractionIdempotencyKey,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        self.0.execute(p, g, o, k)
    }
    fn reconcile<'a>(
        &'a self,
        a: &'a AttemptRecord,
        r: Option<&'a ReceiptRecord>,
        o: &'a Actor,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'a {
        self.0.reconcile(a, r, o)
    }
}

struct AsyncWrappedDocEffect(DocStateEffect);
impl AsyncControlledEffect for AsyncWrappedDocEffect {
    type ApplyError = ControlFault;
    type VerifyError = ControlFault;
    type ReconcileError = ControlFault;
    fn apply<'a>(
        &'a mut self,
        input: &'a NormalizedInput,
        permit: ApplyPermit,
    ) -> impl Future<Output = Result<ApplyResult, ApplyFailure<Self::ApplyError>>> + Send + 'a {
        std::future::ready(self.0.apply(input, permit))
    }
    fn verify<'a>(
        &'a mut self,
        input: &'a NormalizedInput,
        applied: &'a ApplyResult,
    ) -> impl Future<Output = Result<Verification, Self::VerifyError>> + Send + 'a {
        std::future::ready(self.0.verify(input, applied))
    }
    fn reconcile<'a>(
        &'a mut self,
        input: &'a NormalizedInput,
        context: ReconcileContext<'a>,
    ) -> impl Future<Output = Result<Reconciliation, Self::ReconcileError>> + Send + 'a {
        std::future::ready(self.0.reconcile(input, context))
    }
    fn check_precondition<'a>(
        &'a mut self,
        input: &'a NormalizedInput,
        preconditions: &'a Value,
        phase: PreconditionPhase,
    ) -> impl Future<Output = Result<bool, ControlError>> + Send + 'a {
        std::future::ready(self.0.check_precondition(input, preconditions, phase))
    }
}

#[test]
fn w5_w6_async_handler_conformance() -> Result<(), Box<dyn Error>> {
    // Async W5 idempotency scope & notAppliedFence
    let w5 = idempotency_vector()?;
    for case in w5["idempotencyScopeCases"]["cases"]
        .as_array()
        .ok_or("missing scope cases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        let first = &case["first"];
        let second = &case["second"];

        let policy = Arc::new(AsyncRecordingPolicy {
            allow_request: AtomicBool::new(first["policyRequestAllows"].as_bool().ok_or("allow")?),
            request_checks: AtomicUsize::new(0),
        });

        let clock = ManualClock::new(1_000);
        let interaction1 = ControlInteractionRef::new(
            first["interactionId"].as_str().ok_or("id")?,
            first["contractDigest"].as_str().ok_or("digest")?,
        )?;
        let mut handler = AsyncControlledHandler::new(
            interaction1,
            InMemoryControlStore::default(),
            clock,
            DeterministicIds::new("aw5")?,
            SharedAsyncPolicy(Arc::clone(&policy)),
        );
        let mut effect = AsyncWrappedDocEffect(DocStateEffect::new(true));
        if let Some(p) = first.get("preconditions")
            && let Some(rev) = p.get("expectedRevision").and_then(Value::as_u64)
        {
            effect.0.docs.insert("doc-1".to_owned(), rev);
        }
        let input1 =
            NormalizedInput::new("application/json", serde_json::to_vec(&first["input"])?)?;
        let opts1 = ControlRequestOptions {
            request_idempotency_key: Some(
                first["idempotencyKey"].as_str().ok_or("key")?.to_owned(),
            ),
            preconditions: first.get("preconditions").cloned(),
            ..ControlRequestOptions::default()
        };
        let p1 = block_on(handler.request_with_options(
            input1,
            Actor::new(first["requestedBy"].as_str().ok_or("actor")?)?,
            duration(60_000)?,
            opts1,
            &mut effect,
        ))?;
        let plan_calls_after_first = effect.0.plan_calls;

        if case["attemptLeaseActive"] == true {
            let approval = block_on(handler.approve(
                p1.id(),
                ApprovalDecision::Approved,
                Actor::new("approver")?,
                duration(50_000)?,
            ))?;
            let grant =
                block_on(handler.grant(approval.id(), Actor::new("grantor")?, duration(40_000)?))?;
            effect.0.force_uncertain_apply = true;
            let _ = block_on(handler.execute(
                grant.id(),
                InteractionIdempotencyKey::new("exec-active")?,
                Actor::new("worker")?,
                duration(10_000)?,
                &mut effect,
            ))?;
        }

        let second_interaction = ControlInteractionRef::new(
            second["interactionId"].as_str().ok_or("id2")?,
            second["contractDigest"].as_str().ok_or("digest2")?,
        )?;
        let (_old_ref, store, c, ids, pol) = handler.into_parts();
        let mut handler2 = AsyncControlledHandler::new(second_interaction, store, c, ids, pol);
        policy.allow_request.store(
            second["policyRequestAllows"].as_bool().ok_or("allow2")?,
            Ordering::SeqCst,
        );
        let input2 =
            NormalizedInput::new("application/json", serde_json::to_vec(&second["input"])?)?;
        let opts2 = ControlRequestOptions {
            request_idempotency_key: Some(
                second["idempotencyKey"].as_str().ok_or("key2")?.to_owned(),
            ),
            preconditions: second.get("preconditions").cloned(),
            ..ControlRequestOptions::default()
        };
        let res2 = block_on(handler2.request_with_options(
            input2,
            Actor::new(second["requestedBy"].as_str().ok_or("actor2")?)?,
            duration(60_000)?,
            opts2,
            &mut effect,
        ));
        match case["outcome"].as_str().ok_or("outcome")? {
            "existing-proposal" => {
                let p2 = res2?;
                assert_eq!(p1.id(), p2.id(), "{name}");
                assert_eq!(effect.0.plan_calls, plan_calls_after_first, "{name}");
            }
            "new-proposal" => {
                let p2 = res2?;
                assert_ne!(p1.id(), p2.id(), "{name}");
            }
            "rejected" => {
                let err = res2.err().ok_or("expected rejection")?;
                assert_eq!(err.code(), case["code"].as_str().ok_or("code")?, "{name}");
            }
            other => return Err(format!("unknown outcome {other}").into()),
        }
    }

    // Async W6 preconditions
    for case in w5["preconditionCases"]
        .as_array()
        .ok_or("missing precondition cases")?
    {
        let name = case["name"].as_str().ok_or("name")?;
        let use_custom = case
            .get("hasCustomCheckPrecondition")
            .and_then(Value::as_bool)
            != Some(false);
        let mut handler = AsyncControlledHandler::new(
            ControlInteractionRef::new("docs.edit", "sha256:abc")?,
            InMemoryControlStore::default(),
            ManualClock::new(1_000),
            DeterministicIds::new("aw6")?,
            AllowAll,
        );
        let mut effect = AsyncWrappedDocEffect(DocStateEffect::new(use_custom));
        if name == "null-preconditions-rejected-for-ts-rust-parity" {
            let err = block_on(handler.request_with_options(
                NormalizedInput::new("application/json", b"{}".to_vec())?,
                Actor::new("alice")?,
                duration(10_000)?,
                ControlRequestOptions {
                    preconditions: Some(Value::Null),
                    ..ControlRequestOptions::default()
                },
                &mut effect,
            ))
            .err()
            .ok_or("null rejected")?;
            assert_eq!(err.code(), "CONTROL_INVALID_PRECONDITION");
            continue;
        }
        if use_custom {
            effect.0.docs.insert(
                "doc-1".to_owned(),
                case["hostStateAtPlan"]["doc-1"]["revision"]
                    .as_u64()
                    .ok_or("rev")?,
            );
        } else {
            effect.0.docs.insert(
                "doc-1".to_owned(),
                case["planBaselineAtPlan"]["revision"]
                    .as_u64()
                    .ok_or("plan rev")?,
            );
        }
        let req = block_on(handler.request_with_options(
            NormalizedInput::new("application/json", b"{}".to_vec())?,
            Actor::new("alice")?,
            duration(50_000)?,
            ControlRequestOptions {
                preconditions: Some(case["preconditions"].clone()),
                ..ControlRequestOptions::default()
            },
            &mut effect,
        ));
        if case["failedAt"].as_str() == Some("plan") {
            let err = req.err().ok_or("expected plan failure")?;
            assert_eq!(err.code(), "CONTROL_PRECONDITION_FAILED", "{name}");
            continue;
        }
        let proposal = req?;
        let approval = block_on(handler.approve(
            proposal.id(),
            ApprovalDecision::Approved,
            Actor::new("approver")?,
            duration(40_000)?,
        ))?;
        let grant =
            block_on(handler.grant(approval.id(), Actor::new("grantor")?, duration(30_000)?))?;
        if use_custom {
            effect.0.docs.insert(
                "doc-1".to_owned(),
                case["hostStateAtExecute"]["doc-1"]["revision"]
                    .as_u64()
                    .ok_or("exec rev")?,
            );
        } else {
            effect.0.docs.insert(
                "doc-1".to_owned(),
                case["planBaselineAtExecute"]["revision"]
                    .as_u64()
                    .ok_or("exec plan rev")?,
            );
        }
        let exec = block_on(handler.execute(
            grant.id(),
            InteractionIdempotencyKey::new("exec")?,
            Actor::new("worker")?,
            duration(5_000)?,
            &mut effect,
        ));
        match case["expectedOutcome"].as_str().ok_or("expectedOutcome")? {
            "rejected" => {
                let err = exec.err().ok_or("expected exec failure")?;
                assert_eq!(err.code(), "CONTROL_PRECONDITION_FAILED", "{name}");
                assert_eq!(effect.0.apply_calls, 0, "{name}");
            }
            "completed" => {
                assert!(matches!(exec?, ControlOutcome::Completed(_)), "{name}");
                assert_eq!(effect.0.apply_calls, 1, "{name}");
            }
            other => return Err(format!("unknown expectedOutcome {other}").into()),
        }
    }
    Ok(())
}

use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::Value;

use super::{
    AdmissionDecision, AdmissionInput, AdmissionRequest, Caller, InstallationCallFault,
    InstallationInput, InstallationOutcome, InstallationRequestFault,
};
use crate::control::resolve_request_idempotency_key;
use crate::handoff::{HandoffFaultCause, HandoffRequestMeta};
use crate::lifecycle::{
    Admission, BoundInteraction, InteractionMode, InvocationCertainty, SeamMissReason,
};

#[derive(Clone)]
pub(crate) enum PortableInvocationOutcome {
    Returned(Value),
    Declared {
        code: String,
        details: Value,
    },
    Proposed(Value),
    Denied(String),
    Fault {
        cause: HandoffFaultCause,
        certainty: InvocationCertainty,
    },
}

impl<Context, A> Caller<'_, Context, A>
where
    Context: Sync + ?Sized + 'static,
    A: Admission<Context>,
{
    pub(crate) async fn invoke_portable(
        &self,
        context: &Context,
        bound: &BoundInteraction,
        input: Value,
        request_meta: Option<HandoffRequestMeta>,
    ) -> PortableInvocationOutcome {
        let start = self.binding.seam_start();
        if self.check_live(context).is_err() {
            self.binding
                .emit_seam_miss(SeamMissReason::Revoked, start, context)
                .await;
            return fault(HandoffFaultCause::Revoked, InvocationCertainty::NotStarted);
        }
        let (outcome, denial_stage) = self
            .invoke_portable_raw(context, bound, input, request_meta)
            .await;
        self.emit_portable_result(bound, &outcome, denial_stage, start, context)
            .await;
        outcome
    }

    pub(super) async fn invoke_portable_raw(
        &self,
        context: &Context,
        bound: &BoundInteraction,
        input: Value,
        request_meta: Option<HandoffRequestMeta>,
    ) -> (PortableInvocationOutcome, usize) {
        if self.check_live(context).is_err() {
            return (
                fault(HandoffFaultCause::Revoked, InvocationCertainty::NotStarted),
                0,
            );
        }
        if !self.binding.coordinators.is_empty() && !self.coordinated_input_valid(bound, &input) {
            return (
                fault(
                    HandoffFaultCause::InvalidInput,
                    InvocationCertainty::NotStarted,
                ),
                0,
            );
        }
        let live = || !self.binding.is_revoked_for(context);
        let stage = AtomicUsize::new(0);
        match self
            .binding
            .admission
            .admit(AdmissionRequest {
                context,
                interaction: bound,
                mode: bound.mode(),
                input: AdmissionInput::Portable(&input),
                live: &live,
                admission_stage: &stage,
            })
            .await
        {
            AdmissionDecision::Admit => {}
            AdmissionDecision::Deny { code } => {
                return (
                    PortableInvocationOutcome::Denied(nonempty_code(code)),
                    stage.load(Ordering::Acquire),
                );
            }
        }
        if self.check_live(context).is_err() {
            return (
                fault(HandoffFaultCause::Revoked, InvocationCertainty::NotStarted),
                0,
            );
        }
        let realization_stage = stage.load(Ordering::Acquire).saturating_add(1);
        let outcome = self
            .invoke_after_admission(context, bound, input, request_meta)
            .await;
        (outcome, realization_stage)
    }

    pub(super) async fn dispatch_portable(
        &self,
        context: &Context,
        bound: &BoundInteraction,
        input: Value,
        request_meta: Option<HandoffRequestMeta>,
    ) -> PortableInvocationOutcome {
        if self.check_live(context).is_err() {
            return fault(HandoffFaultCause::Revoked, InvocationCertainty::NotStarted);
        }
        match bound.mode() {
            InteractionMode::Direct => self.invoke_direct(context, bound, input).await,
            InteractionMode::Request => {
                self.invoke_request(context, bound, input, request_meta)
                    .await
            }
        }
    }

    async fn invoke_direct(
        &self,
        context: &Context,
        bound: &BoundInteraction,
        input: Value,
    ) -> PortableInvocationOutcome {
        let Some(realization) = self
            .binding
            .installation
            .direct(bound.interaction_id(), bound.actual_contract_digest())
        else {
            return fault(
                HandoffFaultCause::RealizationFailed,
                InvocationCertainty::NotStarted,
            );
        };
        match realization
            .call(context, InstallationInput::Portable(input))
            .await
        {
            Ok(InstallationOutcome::PortableReturned(value)) => {
                PortableInvocationOutcome::Returned(value)
            }
            Ok(InstallationOutcome::PortableDeclared { code, details }) => {
                PortableInvocationOutcome::Declared { code, details }
            }
            Ok(InstallationOutcome::Denied(code)) => {
                PortableInvocationOutcome::Denied(nonempty_code(code))
            }
            Ok(InstallationOutcome::Returned(_) | InstallationOutcome::Declared(_))
            | Err(InstallationCallFault::InvalidOutcome) => fault(
                HandoffFaultCause::InvalidRealizationOutcome,
                InvocationCertainty::Unknown,
            ),
            Err(InstallationCallFault::InvalidInput) => fault(
                HandoffFaultCause::InvalidInput,
                InvocationCertainty::NotStarted,
            ),
            Err(InstallationCallFault::NotStarted) => fault(
                HandoffFaultCause::RealizationFailed,
                InvocationCertainty::NotStarted,
            ),
            Err(InstallationCallFault::NotCompleted) => fault(
                HandoffFaultCause::RealizationFailed,
                InvocationCertainty::NotCompleted,
            ),
            Err(InstallationCallFault::Unknown) => fault(
                HandoffFaultCause::RealizationFailed,
                InvocationCertainty::Unknown,
            ),
        }
    }

    async fn invoke_request(
        &self,
        context: &Context,
        bound: &BoundInteraction,
        input: Value,
        request_meta: Option<HandoffRequestMeta>,
    ) -> PortableInvocationOutcome {
        let Some(realization) = self
            .binding
            .installation
            .request(bound.interaction_id(), bound.actual_contract_digest())
        else {
            return fault(
                HandoffFaultCause::RequestFailed,
                InvocationCertainty::NotStarted,
            );
        };
        let contract_path = self
            .binding
            .manifest()
            .actual_program()
            .interaction(bound.interaction_id())
            .and_then(|descriptor| descriptor.contract().idempotency_key());
        let Ok(resolved_key) = resolve_request_idempotency_key(
            request_meta
                .as_ref()
                .and_then(HandoffRequestMeta::idempotency_key),
            contract_path,
            &input,
        ) else {
            return fault(
                HandoffFaultCause::InvalidInvocation,
                InvocationCertainty::NotStarted,
            );
        };
        let preconditions = request_meta
            .as_ref()
            .and_then(|meta| meta.preconditions().cloned());
        let effective_meta = match (resolved_key, preconditions, request_meta) {
            (None, None, existing) => existing,
            (idempotency_key, preconditions, _) => {
                let Ok(meta) = HandoffRequestMeta::new(idempotency_key, preconditions) else {
                    return fault(
                        HandoffFaultCause::InvalidInvocation,
                        InvocationCertainty::NotStarted,
                    );
                };
                Some(meta)
            }
        };
        match realization
            .request(context, input, effective_meta.as_ref())
            .await
        {
            Ok(proposal)
                if bound
                    .request_identity()
                    .is_some_and(|request| request.preview_schema().accepts(&proposal)) =>
            {
                PortableInvocationOutcome::Proposed(proposal)
            }
            Ok(_) | Err(InstallationRequestFault::Unknown) => fault(
                HandoffFaultCause::RequestFailed,
                InvocationCertainty::NotStarted,
            ),
            Err(InstallationRequestFault::InvalidInput) => fault(
                HandoffFaultCause::InvalidInput,
                InvocationCertainty::NotStarted,
            ),
            Err(InstallationRequestFault::Denied(code)) => {
                PortableInvocationOutcome::Denied(nonempty_code(code))
            }
            Err(InstallationRequestFault::IdempotencyConflict) => fault(
                HandoffFaultCause::IdempotencyConflict,
                InvocationCertainty::NotStarted,
            ),
            Err(InstallationRequestFault::IdempotencyFenced) => fault(
                HandoffFaultCause::IdempotencyFenced,
                InvocationCertainty::NotStarted,
            ),
            Err(InstallationRequestFault::PreconditionFailed) => fault(
                HandoffFaultCause::PreconditionFailed,
                InvocationCertainty::NotStarted,
            ),
            Err(InstallationRequestFault::Revoked) => {
                fault(HandoffFaultCause::Revoked, InvocationCertainty::NotStarted)
            }
        }
    }
}

fn nonempty_code(code: String) -> String {
    if code.trim().is_empty() {
        "denied".to_owned()
    } else {
        code
    }
}

fn fault(cause: HandoffFaultCause, certainty: InvocationCertainty) -> PortableInvocationOutcome {
    PortableInvocationOutcome::Fault { cause, certainty }
}

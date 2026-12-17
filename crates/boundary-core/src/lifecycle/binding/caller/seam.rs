use std::{
    any::TypeId,
    sync::atomic::{AtomicUsize, Ordering},
};

use serde_json::Value;

use super::{
    Admission, AdmissionDecision, AdmissionInput, AdmissionRequest, Caller, CallerError,
    DirectInputKind, InstallationCallFault, InstallationInput, InstallationOutcome,
    InstallationRequestFault, InteractionMode, PortableInvocationOutcome, PreflightFault,
    RequestError, map_call_preflight, map_request_preflight,
};
use crate::{
    Interaction, PortableFault, WireCodec,
    handoff::HandoffFaultCause,
    lifecycle::{
        BoundInteraction, InvalidInputDiag, InvalidInputRule, InvocationCertainty, SeamMissReason,
        SeamOutcome,
    },
};

#[derive(Clone, Copy, Default)]
pub(super) struct DispatchSeamDetail {
    pub(super) denial_stage: usize,
    pub(super) fault_cause: Option<HandoffFaultCause>,
}

const CODEC_INVALID_INPUT: InvalidInputDiag<'static> = InvalidInputDiag {
    schema_path: "$",
    rule: InvalidInputRule::Codec,
};

impl<Context, A> Caller<'_, Context, A>
where
    Context: Sync + ?Sized + 'static,
    A: Admission<Context>,
{
    pub(super) async fn call_bound<O>(
        &self,
        context: &Context,
        bound: &BoundInteraction,
        interaction: O,
    ) -> (Result<O::Output, CallerError<O::Error>>, DispatchSeamDetail)
    where
        O: Interaction + Sync,
    {
        if !self.binding.coordinators.is_empty() {
            let Ok(input) = O::InputCodec::encode(&interaction).and_then(O::InputCodec::normalize)
            else {
                return (
                    Err(CallerError::InvalidInput),
                    DispatchSeamDetail::default(),
                );
            };
            return self.call_coordinated::<O>(context, bound, input).await;
        }
        let Some(realization) = self
            .binding
            .installation
            .direct(bound.interaction_id(), bound.actual_contract_digest())
        else {
            return (
                Err(CallerError::Unknown),
                DispatchSeamDetail {
                    denial_stage: 0,
                    fault_cause: Some(HandoffFaultCause::RealizationFailed),
                },
            );
        };
        let exact_contract = bound.expected_contract_digest() == bound.actual_contract_digest();
        let portable_input = match realization.input_kind() {
            DirectInputKind::Native(actual_type)
                if exact_contract && actual_type == TypeId::of::<O>() =>
            {
                None
            }
            DirectInputKind::Native(_) | DirectInputKind::Portable => {
                match O::InputCodec::encode(&interaction).and_then(O::InputCodec::normalize) {
                    Ok(input) => Some(input),
                    Err(_) => {
                        return (
                            Err(CallerError::InvalidInput),
                            DispatchSeamDetail::default(),
                        );
                    }
                }
            }
        };
        let admission_input = match portable_input.as_ref() {
            Some(input) => AdmissionInput::Portable(input),
            None => AdmissionInput::Native(&interaction),
        };
        let live = || !self.binding.is_revoked_for(context);
        let stage = AtomicUsize::new(0);
        match self
            .binding
            .admission
            .admit(AdmissionRequest {
                context,
                interaction: bound,
                mode: InteractionMode::Direct,
                input: admission_input,
                live: &live,
                admission_stage: &stage,
            })
            .await
        {
            AdmissionDecision::Admit => {}
            AdmissionDecision::Deny { code } => {
                return (
                    Err(CallerError::Denied { code }),
                    DispatchSeamDetail {
                        denial_stage: stage.load(Ordering::Acquire),
                        fault_cause: None,
                    },
                );
            }
        }
        if let Err(fault) = self.check_live(context) {
            return (
                Err(map_call_preflight(fault)),
                DispatchSeamDetail::default(),
            );
        }
        let input = match portable_input {
            Some(input) => InstallationInput::Portable(input),
            None => InstallationInput::Native(Box::new(interaction)),
        };
        let realization_stage = stage.load(Ordering::Acquire).saturating_add(1);
        map_direct_outcome::<O>(realization.call(context, input).await, realization_stage)
    }

    pub(super) async fn request_bound<O>(
        &self,
        context: &Context,
        bound: &BoundInteraction,
        interaction: O,
    ) -> (Result<Value, RequestError>, DispatchSeamDetail)
    where
        O: Interaction,
    {
        let Ok(input) = O::InputCodec::encode(&interaction).and_then(O::InputCodec::normalize)
        else {
            return (
                Err(RequestError::InvalidInput),
                DispatchSeamDetail::default(),
            );
        };
        if !self.binding.coordinators.is_empty() {
            return self.request_coordinated(context, bound, input).await;
        }
        let live = || !self.binding.is_revoked_for(context);
        let stage = AtomicUsize::new(0);
        match self
            .binding
            .admission
            .admit(AdmissionRequest {
                context,
                interaction: bound,
                mode: InteractionMode::Request,
                input: AdmissionInput::Portable(&input),
                live: &live,
                admission_stage: &stage,
            })
            .await
        {
            AdmissionDecision::Admit => {}
            AdmissionDecision::Deny { code } => {
                return (
                    Err(RequestError::Denied { code }),
                    DispatchSeamDetail {
                        denial_stage: stage.load(Ordering::Acquire),
                        fault_cause: None,
                    },
                );
            }
        }
        if let Err(fault) = self.check_live(context) {
            return (
                Err(map_request_preflight(fault)),
                DispatchSeamDetail::default(),
            );
        }
        let Some(realization) = self
            .binding
            .installation
            .request(bound.interaction_id(), bound.actual_contract_digest())
        else {
            return (
                Err(RequestError::Unknown),
                DispatchSeamDetail {
                    denial_stage: 0,
                    fault_cause: Some(HandoffFaultCause::RequestFailed),
                },
            );
        };
        let realization_stage = stage.load(Ordering::Acquire).saturating_add(1);
        match realization.request(context, input, None).await {
            Ok(proposal) => (Ok(proposal), DispatchSeamDetail::default()),
            Err(InstallationRequestFault::InvalidInput) => (
                Err(RequestError::InvalidInput),
                DispatchSeamDetail::default(),
            ),
            Err(InstallationRequestFault::Denied(code)) => (
                Err(RequestError::Denied { code }),
                DispatchSeamDetail {
                    denial_stage: realization_stage,
                    fault_cause: None,
                },
            ),
            Err(InstallationRequestFault::IdempotencyConflict) => (
                Err(RequestError::IdempotencyConflict),
                DispatchSeamDetail::default(),
            ),
            Err(InstallationRequestFault::IdempotencyFenced) => (
                Err(RequestError::IdempotencyFenced),
                DispatchSeamDetail::default(),
            ),
            Err(InstallationRequestFault::PreconditionFailed) => (
                Err(RequestError::PreconditionFailed),
                DispatchSeamDetail::default(),
            ),
            Err(InstallationRequestFault::Revoked) => {
                (Err(RequestError::Revoked), DispatchSeamDetail::default())
            }
            Err(InstallationRequestFault::Unknown) => (
                Err(RequestError::Unknown),
                DispatchSeamDetail {
                    denial_stage: 0,
                    fault_cause: Some(HandoffFaultCause::RequestFailed),
                },
            ),
        }
    }

    pub(super) async fn emit_preflight_miss(
        &self,
        fault: PreflightFault,
        start: Option<u128>,
        context: &Context,
    ) {
        let reason = match fault {
            PreflightFault::Revoked => SeamMissReason::Revoked,
            PreflightFault::ModeNotSelected => SeamMissReason::DisallowedMode,
            PreflightFault::UnknownInteraction => SeamMissReason::UnknownInteraction,
            PreflightFault::WrongProjection => SeamMissReason::StaleBinding,
        };
        self.binding.emit_seam_miss(reason, start, context).await;
    }

    pub(super) async fn emit_call_result<O: Interaction>(
        &self,
        bound: &BoundInteraction,
        result: &Result<O::Output, CallerError<O::Error>>,
        detail: DispatchSeamDetail,
        start: Option<u128>,
        context: &Context,
    ) {
        let (certainty, outcome) = match result {
            Ok(_) => (InvocationCertainty::Completed, SeamOutcome::Returned),
            Err(CallerError::Declared(error)) => (
                InvocationCertainty::Completed,
                SeamOutcome::DeclaredError { code: error.code() },
            ),
            Err(CallerError::Denied { code }) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Denied {
                    code,
                    stage: detail.denial_stage,
                },
            ),
            Err(CallerError::Revoked) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Fault {
                    cause: HandoffFaultCause::Revoked,
                    invalid_input: None,
                },
            ),
            Err(CallerError::InvalidInput) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Fault {
                    cause: HandoffFaultCause::InvalidInput,
                    invalid_input: Some(CODEC_INVALID_INPUT),
                },
            ),
            Err(error) => (
                error.certainty(),
                SeamOutcome::Fault {
                    cause: detail
                        .fault_cause
                        .unwrap_or(HandoffFaultCause::RealizationFailed),
                    invalid_input: None,
                },
            ),
        };
        self.binding
            .emit_seam_invoked(bound, certainty, outcome, start, context)
            .await;
    }

    pub(super) async fn emit_request_result(
        &self,
        bound: &BoundInteraction,
        result: &Result<Value, RequestError>,
        detail: DispatchSeamDetail,
        start: Option<u128>,
        context: &Context,
    ) {
        let (certainty, outcome) = match result {
            Ok(_) => (InvocationCertainty::NotStarted, SeamOutcome::Proposed),
            Err(RequestError::Denied { code }) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Denied {
                    code,
                    stage: detail.denial_stage,
                },
            ),
            Err(RequestError::Revoked) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Fault {
                    cause: HandoffFaultCause::Revoked,
                    invalid_input: None,
                },
            ),
            Err(RequestError::IdempotencyConflict) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Fault {
                    cause: HandoffFaultCause::IdempotencyConflict,
                    invalid_input: None,
                },
            ),
            Err(RequestError::IdempotencyFenced) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Fault {
                    cause: HandoffFaultCause::IdempotencyFenced,
                    invalid_input: None,
                },
            ),
            Err(RequestError::PreconditionFailed) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Fault {
                    cause: HandoffFaultCause::PreconditionFailed,
                    invalid_input: None,
                },
            ),
            Err(RequestError::InvalidInput) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Fault {
                    cause: HandoffFaultCause::InvalidInput,
                    invalid_input: Some(CODEC_INVALID_INPUT),
                },
            ),
            Err(error) => (
                error.certainty(),
                SeamOutcome::Fault {
                    cause: detail
                        .fault_cause
                        .unwrap_or(HandoffFaultCause::RequestFailed),
                    invalid_input: None,
                },
            ),
        };
        self.binding
            .emit_seam_invoked(bound, certainty, outcome, start, context)
            .await;
    }

    pub(super) async fn emit_portable_result(
        &self,
        bound: &BoundInteraction,
        outcome: &PortableInvocationOutcome,
        denial_stage: usize,
        start: Option<u128>,
        context: &Context,
    ) {
        let (certainty, seam_outcome) = match outcome {
            PortableInvocationOutcome::Returned(_) => {
                (InvocationCertainty::Completed, SeamOutcome::Returned)
            }
            PortableInvocationOutcome::Declared { code, .. } => (
                InvocationCertainty::Completed,
                SeamOutcome::DeclaredError { code },
            ),
            PortableInvocationOutcome::Proposed(_) => {
                (InvocationCertainty::NotStarted, SeamOutcome::Proposed)
            }
            PortableInvocationOutcome::Denied(code) => (
                InvocationCertainty::NotStarted,
                SeamOutcome::Denied {
                    code,
                    stage: denial_stage,
                },
            ),
            PortableInvocationOutcome::Fault { cause, certainty } => (
                *certainty,
                SeamOutcome::Fault {
                    cause: *cause,
                    invalid_input: (*cause == HandoffFaultCause::InvalidInput)
                        .then_some(CODEC_INVALID_INPUT),
                },
            ),
        };
        self.binding
            .emit_seam_invoked(bound, certainty, seam_outcome, start, context)
            .await;
    }
}

fn map_direct_outcome<O: Interaction>(
    outcome: Result<InstallationOutcome, InstallationCallFault>,
    realization_stage: usize,
) -> (Result<O::Output, CallerError<O::Error>>, DispatchSeamDetail) {
    match outcome {
        Ok(InstallationOutcome::Returned(value)) => match value.downcast::<O::Output>() {
            Ok(output) => (Ok(*output), DispatchSeamDetail::default()),
            Err(_) => (Err(CallerError::Unknown), invalid_outcome_detail()),
        },
        Ok(InstallationOutcome::Declared(value)) => match value.downcast::<O::Error>() {
            Ok(error) => (
                Err(CallerError::Declared(*error)),
                DispatchSeamDetail::default(),
            ),
            Err(_) => (Err(CallerError::Unknown), invalid_outcome_detail()),
        },
        Ok(InstallationOutcome::PortableReturned(value)) => match O::OutputCodec::decode(value) {
            Ok(output) => (Ok(output), DispatchSeamDetail::default()),
            Err(_) => (Err(CallerError::Unknown), invalid_outcome_detail()),
        },
        Ok(InstallationOutcome::PortableDeclared { code, details }) => {
            match crate::codec::decode_declared::<O::Error, O::ErrorCodec>(&code, details) {
                Ok(error) => (
                    Err(CallerError::Declared(error)),
                    DispatchSeamDetail::default(),
                ),
                Err(_) => (Err(CallerError::Unknown), invalid_outcome_detail()),
            }
        }
        Ok(InstallationOutcome::Denied(code)) => (
            Err(CallerError::Denied { code }),
            DispatchSeamDetail {
                denial_stage: realization_stage,
                fault_cause: None,
            },
        ),
        Err(InstallationCallFault::InvalidInput) => (
            Err(CallerError::InvalidInput),
            DispatchSeamDetail::default(),
        ),
        Err(InstallationCallFault::NotStarted) => {
            (Err(CallerError::NotStarted), DispatchSeamDetail::default())
        }
        Err(InstallationCallFault::NotCompleted) => (
            Err(CallerError::NotCompleted),
            DispatchSeamDetail::default(),
        ),
        Err(InstallationCallFault::InvalidOutcome) => {
            (Err(CallerError::Unknown), invalid_outcome_detail())
        }
        Err(InstallationCallFault::Unknown) => {
            (Err(CallerError::Unknown), DispatchSeamDetail::default())
        }
    }
}

const fn invalid_outcome_detail() -> DispatchSeamDetail {
    DispatchSeamDetail {
        denial_stage: 0,
        fault_cause: Some(HandoffFaultCause::InvalidRealizationOutcome),
    }
}

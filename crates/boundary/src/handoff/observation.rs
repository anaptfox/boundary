use super::{
    CheckedHandoff, HandoffError, HandoffFaultCause, HandoffInvocation, HandoffOutcome,
    HandoffResult,
};
use crate::{
    canonical_json,
    lifecycle::{Admission, InvocationObservation, InvocationResultKind, build_observation},
};
use serde_json::Value;
use std::future::Future;

impl<Context, A> CheckedHandoff<'_, Context, A>
where
    Context: Sync + ?Sized + 'static,
    A: Admission<Context>,
{
    /// Invokes once and awaits optional host-owned publication of validated evidence.
    /// Publication errors cannot alter execution truth. Inputs, outputs and context
    /// are never published; the host explicitly chooses redacted correlation data.
    ///
    /// # Errors
    /// Returns the same pre-dispatch identity errors as [`Self::invoke`].
    pub async fn invoke_observed<Publish, Published, DeliveryError>(
        &self,
        invocation: HandoffInvocation,
        context: &Context,
        correlation: Option<Value>,
        publish: Publish,
    ) -> Result<HandoffOutcome, HandoffError>
    where
        Publish: FnOnce(InvocationObservation) -> Published,
        Published: Future<Output = Result<(), DeliveryError>>,
    {
        let interaction_id = invocation.interaction_id().clone();
        let mode = invocation.mode();
        let input = invocation.input().clone();
        let correlation = correlation.filter(|value| canonical_json(value).is_ok());
        let outcome = self.invoke(invocation, context).await?;
        let valid_input = !matches!(
            outcome.result(),
            HandoffResult::Fault {
                cause: HandoffFaultCause::InvalidInput,
                ..
            }
        );
        let result_kind = match outcome.result() {
            HandoffResult::Returned { .. } => InvocationResultKind::Returned,
            HandoffResult::DeclaredError { .. } => InvocationResultKind::DeclaredError,
            HandoffResult::Proposed { .. } => InvocationResultKind::Proposed,
            HandoffResult::Denied { .. } => InvocationResultKind::Denied,
            HandoffResult::Fault { .. } => InvocationResultKind::Fault,
        };
        if let Some(bound) = self
            .manifest()
            .interactions()
            .iter()
            .find(|entry| entry.interaction_id() == &interaction_id && entry.mode() == mode)
            && let Ok(observation) = build_observation(
                self.manifest(),
                bound,
                outcome.certainty(),
                result_kind,
                valid_input.then_some(&input),
                correlation,
            )
        {
            let _ = publish(observation).await;
        }
        Ok(outcome)
    }
}

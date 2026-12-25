use std::future::Future;

use serde_json::Value;

use super::{Admission, Caller, CallerError, InteractionMode, RequestError};
use crate::{
    Interaction, WireCodec, canonical_json,
    lifecycle::{
        InvocationCertainty, InvocationObservation, InvocationResultKind, ProjectionHandle,
        build_observation,
    },
};

impl<Context, A> Caller<'_, Context, A>
where
    Context: Sync + ?Sized + 'static,
    A: Admission<Context>,
{
    /// Executes a direct realization and awaits host-owned publication of
    /// validated invocation evidence, including resolved `scopedReads` and
    /// `scopedChanges` when footprints declare `{input.*}` templates.
    ///
    /// Publication errors cannot alter execution truth. Inputs, outputs, and
    /// host context are never published.
    ///
    /// # Errors
    ///
    /// Returns the exact declared interaction error or a stable lifecycle fault
    /// identical to [`Self::call`].
    pub async fn call_observed<O, Publish, Published, DeliveryError>(
        &self,
        context: &Context,
        handle: &ProjectionHandle<O>,
        interaction: O,
        correlation: Option<Value>,
        publish: Publish,
    ) -> Result<O::Output, CallerError<O::Error>>
    where
        O: Interaction + Sync,
        Publish: FnOnce(InvocationObservation) -> Published,
        Published: Future<Output = Result<(), DeliveryError>>,
    {
        let bound = self.selected(handle, InteractionMode::Direct).ok().cloned();
        let scoped_input = bound
            .as_ref()
            .filter(|entry| self.has_scoped_footprints(entry.interaction_id()))
            .and_then(|_| {
                O::InputCodec::encode(&interaction)
                    .and_then(O::InputCodec::normalize)
                    .ok()
            });
        let result = self.call(context, handle, interaction).await;
        if let Some(bound) = bound {
            let (certainty, result_kind, valid_input) = match &result {
                Ok(_) => (
                    InvocationCertainty::Completed,
                    InvocationResultKind::Returned,
                    true,
                ),
                Err(error) => (
                    error.certainty(),
                    error.result_kind(),
                    !matches!(error, CallerError::InvalidInput),
                ),
            };
            let correlation = correlation.filter(|value| canonical_json(value).is_ok());
            if let Ok(observation) = build_observation(
                self.binding.manifest(),
                &bound,
                certainty,
                result_kind,
                valid_input.then_some(scoped_input.as_ref()).flatten(),
                correlation,
            ) {
                let _ = publish(observation).await;
            }
        }
        result
    }

    /// Creates a request and awaits host-owned publication of validated
    /// invocation evidence. Publication errors cannot alter execution truth.
    ///
    /// # Errors
    ///
    /// Returns the same admission, lifecycle, or request faults as
    /// [`Self::request`].
    pub async fn request_observed<O, Publish, Published, DeliveryError>(
        &self,
        context: &Context,
        handle: &ProjectionHandle<O>,
        interaction: O,
        correlation: Option<Value>,
        publish: Publish,
    ) -> Result<Value, RequestError>
    where
        O: Interaction,
        Publish: FnOnce(InvocationObservation) -> Published,
        Published: Future<Output = Result<(), DeliveryError>>,
    {
        let bound = self
            .selected(handle, InteractionMode::Request)
            .ok()
            .cloned();
        let scoped_input = bound
            .as_ref()
            .filter(|entry| self.has_scoped_footprints(entry.interaction_id()))
            .and_then(|_| {
                O::InputCodec::encode(&interaction)
                    .and_then(O::InputCodec::normalize)
                    .ok()
            });
        let result = self.request(context, handle, interaction).await;
        if let Some(bound) = bound {
            let (certainty, result_kind, valid_input) = match &result {
                Ok(_) => (
                    InvocationCertainty::NotStarted,
                    InvocationResultKind::Proposed,
                    true,
                ),
                Err(error) => (
                    error.certainty(),
                    error.result_kind(),
                    !matches!(error, RequestError::InvalidInput),
                ),
            };
            let correlation = correlation.filter(|value| canonical_json(value).is_ok());
            if let Ok(observation) = build_observation(
                self.binding.manifest(),
                &bound,
                certainty,
                result_kind,
                valid_input.then_some(scoped_input.as_ref()).flatten(),
                correlation,
            ) {
                let _ = publish(observation).await;
            }
        }
        result
    }

    fn has_scoped_footprints(&self, id: &crate::InteractionId) -> bool {
        self.binding
            .manifest()
            .actual_program()
            .interaction(id)
            .is_some_and(|descriptor| {
                let contract = descriptor.contract();
                contract.reads().iter().any(|value| value.contains('{'))
                    || contract.changes().iter().any(|value| value.contains('{'))
            })
    }
}

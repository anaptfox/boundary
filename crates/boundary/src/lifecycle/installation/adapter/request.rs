use std::{future::Future, marker::PhantomData};

use serde_json::Value;
use thiserror::Error;

use super::{BoxFuture, DynamicRequest, InstallationRequestFault};
use crate::control::ControlError;
use crate::handoff::HandoffRequestMeta;
use crate::{Interaction, WireCodec, canonical_json};

/// Public failure returned by a request realization.
#[derive(Clone, Debug, Error, Eq, PartialEq)]
#[non_exhaustive]
pub enum RequestCapabilityFault {
    /// Host policy rejected the request.
    #[error("request denied: {code}")]
    Denied {
        /// Stable host-owned denial code.
        code: String,
    },
    /// Request-level idempotency key conflicted with a different existing proposal.
    #[error("request idempotency conflict")]
    IdempotencyConflict,
    /// Request-level idempotency key was permanently fenced after not-applied settlement.
    #[error("request idempotency fenced")]
    IdempotencyFenced,
    /// Commit-time host preconditions failed.
    #[error("request precondition failed")]
    PreconditionFailed,
    /// Authority or control root was revoked.
    #[error("request authority revoked")]
    Revoked,
    /// Request creation failed without exposing implementation details.
    #[error("request capability unavailable")]
    Unavailable,
}

impl From<ControlError> for RequestCapabilityFault {
    fn from(error: ControlError) -> Self {
        match error {
            ControlError::Denied | ControlError::Policy(_) => Self::Denied {
                code: error.code().to_owned(),
            },
            ControlError::IdempotencyConflict(_) => Self::IdempotencyConflict,
            ControlError::IdempotencyFenced(_) => Self::IdempotencyFenced,
            ControlError::PreconditionFailed(_) => Self::PreconditionFailed,
            ControlError::Revoked(_) => Self::Revoked,
            _ => Self::Unavailable,
        }
    }
}

/// A typed capability that creates a request without applying the interaction.
pub trait RequestCapability<O, Context = ()>: Send + Sync + 'static
where
    O: Interaction,
    Context: Sync + ?Sized,
{
    /// Creates portable public request data.
    fn request<'a>(
        &'a self,
        context: &'a Context,
        interaction: O,
    ) -> impl Future<Output = Result<Value, RequestCapabilityFault>> + Send + 'a;

    /// Creates portable public request data with optional validated request metadata
    /// (`idempotencyKey` and `preconditions`) forwarded from Handoff or Control.
    fn request_with_meta<'a>(
        &'a self,
        context: &'a Context,
        interaction: O,
        _request_meta: Option<&'a HandoffRequestMeta>,
    ) -> impl Future<Output = Result<Value, RequestCapabilityFault>> + Send + 'a {
        self.request(context, interaction)
    }
}

pub(super) struct BoundRequest<O, C: Sync + ?Sized, H> {
    pub(super) handler: H,
    pub(super) _marker: PhantomData<fn(O, &C)>,
}

impl<O, C, H> DynamicRequest<C> for BoundRequest<O, C, H>
where
    O: Interaction,
    C: Sync + ?Sized,
    H: RequestCapability<O, C>,
{
    fn request<'a>(
        &'a self,
        context: &'a C,
        input: Value,
        request_meta: Option<&'a HandoffRequestMeta>,
    ) -> BoxFuture<'a, Result<Value, InstallationRequestFault>> {
        Box::pin(async move {
            let interaction =
                O::InputCodec::decode(input).map_err(|_| InstallationRequestFault::InvalidInput)?;
            let proposal = self
                .handler
                .request_with_meta(context, interaction, request_meta)
                .await
                .map_err(|error| match error {
                    RequestCapabilityFault::Denied { code } => {
                        InstallationRequestFault::Denied(code)
                    }
                    RequestCapabilityFault::IdempotencyConflict => {
                        InstallationRequestFault::IdempotencyConflict
                    }
                    RequestCapabilityFault::IdempotencyFenced => {
                        InstallationRequestFault::IdempotencyFenced
                    }
                    RequestCapabilityFault::PreconditionFailed => {
                        InstallationRequestFault::PreconditionFailed
                    }
                    RequestCapabilityFault::Revoked => InstallationRequestFault::Revoked,
                    RequestCapabilityFault::Unavailable => InstallationRequestFault::Unknown,
                })?;
            canonical_json(&proposal).map_err(|_| InstallationRequestFault::Unknown)?;
            Ok(proposal)
        })
    }
}

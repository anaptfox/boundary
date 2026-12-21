use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use super::validation::{bounds_failure, invalid_invocation};
use super::{HandoffError, HandoffLimits};
use crate::canonical_json;
use crate::control::{is_valid_ascii_key, validate_preconditions};
use crate::handoff::bounds::guard_untrusted_value;

/// Optional request-mode metadata carried on version 1 Handoff invocations.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRequestMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    idempotency_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preconditions: Option<Value>,
}

impl HandoffRequestMeta {
    /// Constructs validated request-mode metadata.
    ///
    /// # Errors
    ///
    /// Returns [`HandoffError`] when `idempotency_key` fails `0x21..=0x7E`
    /// (1..=256 bytes) validation or when `preconditions` is `Value::Null` or
    /// non-portable JSON.
    pub fn new(
        idempotency_key: Option<String>,
        preconditions: Option<Value>,
    ) -> Result<Self, HandoffError> {
        let meta = Self {
            idempotency_key,
            preconditions,
        };
        meta.validate()?;
        Ok(meta)
    }

    /// Returns the optional request-level idempotency key.
    #[must_use]
    pub fn idempotency_key(&self) -> Option<&str> {
        self.idempotency_key.as_deref()
    }

    /// Returns the optional non-null commit-time preconditions.
    #[must_use]
    pub const fn preconditions(&self) -> Option<&Value> {
        self.preconditions.as_ref()
    }

    pub(super) fn validate(&self) -> Result<(), HandoffError> {
        if let Some(key) = &self.idempotency_key
            && !is_valid_ascii_key(key)
        {
            return Err(invalid_invocation("invocation.requestMeta.idempotencyKey"));
        }
        if let Some(preconditions) = &self.preconditions
            && (validate_preconditions(preconditions).is_err()
                || canonical_json(preconditions).is_err())
        {
            return Err(invalid_invocation("invocation.requestMeta.preconditions"));
        }
        Ok(())
    }

    pub(super) fn validate_with_limits(&self, limits: HandoffLimits) -> Result<(), HandoffError> {
        self.validate()?;
        if let Some(key) = &self.idempotency_key
            && key.len() > limits.max_string_length()
        {
            return Err(bounds_failure(
                crate::handoff::HandoffBoundsError::PayloadStringTooLong {
                    actual: key.len(),
                    limit: limits.max_string_length(),
                },
                "invocation.requestMeta.idempotencyKey",
            ));
        }
        if let Some(preconditions) = &self.preconditions {
            guard_untrusted_value(preconditions, limits)
                .map_err(|error| bounds_failure(error, "invocation.requestMeta.preconditions"))?;
        }
        Ok(())
    }
}

fn deserialize_present_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    String::deserialize(deserializer).map(Some)
}

fn deserialize_present_non_null<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    if value.is_null() {
        return Err(serde::de::Error::custom("preconditions must not be null"));
    }
    Ok(Some(value))
}

pub(super) fn deserialize_present_request_meta<'de, D>(
    deserializer: D,
) -> Result<Option<HandoffRequestMeta>, D::Error>
where
    D: Deserializer<'de>,
{
    HandoffRequestMeta::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawRequestMeta {
    #[serde(default, deserialize_with = "deserialize_present_string")]
    idempotency_key: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_non_null")]
    preconditions: Option<Value>,
}

impl<'de> Deserialize<'de> for HandoffRequestMeta {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawRequestMeta::deserialize(deserializer)?;
        Self::new(raw.idempotency_key, raw.preconditions).map_err(serde::de::Error::custom)
    }
}

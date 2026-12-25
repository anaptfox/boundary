#![allow(clippy::missing_errors_doc)]

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{Actor, ControlError, NormalizedInput, ProposalId};
use crate::canonical_json;

const MAX_KEY_BYTES: usize = 256;

/// Returns `true` when `value` is 1..=256 printable non-whitespace ASCII bytes (`0x21..=0x7E`).
#[must_use]
pub fn is_valid_ascii_key(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_KEY_BYTES
        && bytes.iter().all(|byte| (0x21..=0x7E).contains(byte))
}

/// Validates a request-level idempotency key (`0x21..=0x7E`, 1..=256 bytes).
pub fn validate_request_idempotency_key(value: &str) -> Result<(), ControlError> {
    if !is_valid_ascii_key(value) {
        return Err(ControlError::InvalidIdempotencyKey(
            "idempotency key must be 1..=256 printable non-whitespace ASCII bytes",
        ));
    }
    Ok(())
}

/// Validates a host-derived authority-root revocation key (`0x21..=0x7E`, 1..=256 bytes).
pub fn validate_revocation_key(value: &str) -> Result<(), ControlError> {
    if !is_valid_ascii_key(value) {
        return Err(ControlError::InvalidRevocationKey(
            "revocation key must be 1..=256 printable non-whitespace ASCII bytes",
        ));
    }
    Ok(())
}

/// Validates optional commit-time preconditions, rejecting `Value::Null`.
pub fn validate_preconditions(value: &Value) -> Result<(), ControlError> {
    if value.is_null() {
        return Err(ControlError::InvalidPrecondition(
            "preconditions must not be null",
        ));
    }
    canonical_json(value).map_err(|_| {
        ControlError::InvalidPrecondition("preconditions must be portable finite JSON")
    })?;
    Ok(())
}

/// Compares two portable JSON values using canonical JSON equivalence.
#[must_use]
pub fn json_equals(left: &Value, right: &Value) -> bool {
    matches!(
        (canonical_json(left), canonical_json(right)),
        (Ok(l), Ok(r)) if l == r
    )
}

/// Resolves and validates a request-level idempotency key from explicit metadata
/// and/or a declared dotted `contract.idempotencyKey` input path.
///
/// Fails closed with [`ControlError::InvalidIdempotencyKey`] when:
/// - either key fails `0x21..=0x7E` (1..=256 bytes) validation,
/// - `contract_path` is present but missing or non-string in `input`, or
/// - both explicit and contract-extracted keys are present and disagree.
pub fn resolve_request_idempotency_key(
    explicit: Option<&str>,
    contract_path: Option<&str>,
    input: &Value,
) -> Result<Option<String>, ControlError> {
    if let Some(key) = explicit {
        validate_request_idempotency_key(key)?;
    }
    let Some(path) = contract_path else {
        return Ok(explicit.map(str::to_owned));
    };
    let mut cursor = input;
    for segment in path.split('.') {
        let Some(object) = cursor.as_object() else {
            return Err(ControlError::InvalidIdempotencyKey(
                "contract idempotencyKey path is missing in input",
            ));
        };
        let Some(next) = object.get(segment) else {
            return Err(ControlError::InvalidIdempotencyKey(
                "contract idempotencyKey path is missing in input",
            ));
        };
        cursor = next;
    }
    let Some(extracted) = cursor.as_str() else {
        return Err(ControlError::InvalidIdempotencyKey(
            "contract idempotencyKey path did not resolve to a string",
        ));
    };
    validate_request_idempotency_key(extracted)?;
    if let Some(key) = explicit
        && key != extracted
    {
        return Err(ControlError::InvalidIdempotencyKey(
            "request idempotencyKey disagrees with contract idempotencyKey",
        ));
    }
    Ok(Some(extracted.to_owned()))
}

/// Uniqueness tuple `(requestedBy, interactionId, idempotencyKey)` for W5 request
/// idempotency and permanent `notAppliedFence` tombstones.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestIdempotencyTuple {
    requested_by: Actor,
    interaction_id: String,
    idempotency_key: String,
}

impl RequestIdempotencyTuple {
    /// Constructs a validated idempotency uniqueness tuple.
    pub fn new(
        requested_by: Actor,
        interaction_id: impl Into<String>,
        idempotency_key: impl Into<String>,
    ) -> Result<Self, ControlError> {
        let interaction_id = interaction_id.into();
        let idempotency_key = idempotency_key.into();
        if !is_valid_ascii_key(&interaction_id) {
            return Err(ControlError::InvalidValue("interaction id"));
        }
        validate_request_idempotency_key(&idempotency_key)?;
        Ok(Self {
            requested_by,
            interaction_id,
            idempotency_key,
        })
    }

    /// Returns the requesting actor.
    #[must_use]
    pub const fn requested_by(&self) -> &Actor {
        &self.requested_by
    }

    /// Returns the interaction identifier.
    #[must_use]
    pub fn interaction_id(&self) -> &str {
        &self.interaction_id
    }

    /// Returns the request-level idempotency key.
    #[must_use]
    pub fn idempotency_key(&self) -> &str {
        &self.idempotency_key
    }
}

/// Optional W4/W5/W6 metadata attached to a Control request.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ControlRequestOptions {
    /// Optional caller-supplied proposal identifier.
    pub proposal_id: Option<ProposalId>,
    /// Optional explicit request-level idempotency key.
    pub request_idempotency_key: Option<String>,
    /// Optional dotted `contract.idempotencyKey` input path.
    pub contract_idempotency_key_path: Option<String>,
    /// Optional journal-private commit-time preconditions (non-null JSON).
    pub preconditions: Option<Value>,
    /// Optional host-derived authority-root revocation key.
    pub revocation_key: Option<String>,
}

pub(super) fn normalized_inputs_match(left: &NormalizedInput, right: &NormalizedInput) -> bool {
    if left.encoding() != right.encoding() {
        return false;
    }
    if left.fingerprint() == right.fingerprint() {
        return true;
    }
    if left.encoding() == "application/json"
        && let (Ok(l), Ok(r)) = (
            serde_json::from_slice::<Value>(left.bytes()),
            serde_json::from_slice::<Value>(right.bytes()),
        )
    {
        return json_equals(&l, &r);
    }
    false
}

pub(super) fn preconditions_match(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(a), Some(b)) => json_equals(a, b),
        _ => false,
    }
}

pub(super) fn resolve_input_idempotency_key(
    options: &ControlRequestOptions,
    input: &NormalizedInput,
) -> Result<Option<String>, ControlError> {
    if let Some(preconditions) = &options.preconditions {
        validate_preconditions(preconditions)?;
    }
    if let Some(revocation_key) = &options.revocation_key {
        validate_revocation_key(revocation_key)?;
    }
    let input_json = if options.contract_idempotency_key_path.is_some() {
        serde_json::from_slice::<Value>(input.bytes()).map_err(|_| {
            ControlError::InvalidIdempotencyKey(
                "contract idempotencyKey requires JSON-encoded input",
            )
        })?
    } else {
        Value::Null
    };
    resolve_request_idempotency_key(
        options.request_idempotency_key.as_deref(),
        options.contract_idempotency_key_path.as_deref(),
        &input_json,
    )
}

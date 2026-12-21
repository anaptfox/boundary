//! Bounded key types, 3-scalar retry-thrash state, and deterministic FNV-1a helpers.

use std::{
    cmp::Ordering,
    hash::{Hash, Hasher},
};

use boundary_core::lifecycle::{
    BindingManifest, InteractionMode, InvalidInputRule, SeamMissReason,
};
use serde::{Deserialize, Serialize};

/// One offered interaction surface registered with [`super::TelemetryAggregator::register_offer`].
#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceOffer {
    /// Digest of the projection offering this surface.
    pub projection_digest: String,
    /// Stable interaction identifier offered by the projection.
    pub interaction_id: String,
    /// Caller-facing alias exposed by the projection.
    pub alias: String,
    /// Execution mode offered for the interaction.
    pub mode: InteractionMode,
}

impl SurfaceOffer {
    /// Creates a new offered surface identity.
    #[must_use]
    pub fn new(
        projection_digest: impl Into<String>,
        interaction_id: impl Into<String>,
        alias: impl Into<String>,
        mode: InteractionMode,
    ) -> Self {
        Self {
            projection_digest: projection_digest.into(),
            interaction_id: interaction_id.into(),
            alias: alias.into(),
            mode,
        }
    }

    /// Extracts every offered surface from a validated `boundary-core` [`BindingManifest`].
    #[must_use]
    pub fn from_binding_manifest(manifest: &BindingManifest) -> Vec<Self> {
        let projection_digest = manifest.projection_digest().as_str();
        manifest
            .interactions()
            .iter()
            .map(|bound| {
                Self::new(
                    projection_digest,
                    bound.interaction_id().as_str(),
                    bound.alias(),
                    bound.mode(),
                )
            })
            .collect()
    }
}

impl Hash for SurfaceOffer {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.projection_digest.hash(state);
        self.interaction_id.hash(state);
        self.alias.hash(state);
        mode_tag(self.mode).hash(state);
    }
}

/// Redacted zero-payload key identifying one schema-friction bucket.
#[derive(Clone, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaFrictionKey {
    /// Stable interaction identifier experiencing invalid input faults.
    pub interaction_id: String,
    /// Redacted zero-payload schema path (`$.user.age`, `$.<additional>`, `$.items[*]`).
    pub schema_path: String,
    /// Closed validation rule token (`required`, `type`, `additionalProperties`, etc.).
    pub rule: String,
}

/// Key identifying one seam-miss bucket for `unmet-demand` analysis.
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeamMissKey {
    /// Digest of the projection where the seam miss occurred.
    pub projection_digest: String,
    /// Why the invocation missed the bound seam.
    pub reason: SeamMissReason,
}

impl Ord for SeamMissKey {
    fn cmp(&self, other: &Self) -> Ordering {
        self.projection_digest
            .cmp(&other.projection_digest)
            .then_with(|| miss_reason_rank(self.reason).cmp(&miss_reason_rank(other.reason)))
    }
}

impl PartialOrd for SeamMissKey {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Fixed 3-scalar per-session state for bounded `retry-thrash` detection.
///
/// Tracks consecutive failures on the same surface key without storing event
/// histories or emitting `read-burst` signals on healthy read traffic.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryThrashState {
    /// Deterministic 64-bit hash of the last observed surface or seam-miss key.
    pub last_key_hash: u64,
    /// Current streak of consecutive failures on `last_key_hash`.
    pub consecutive_failures: u32,
    /// Peak consecutive failure streak reached during this session's lifetime in the LRU.
    pub peak_consecutive_failures: u32,
}

impl RetryThrashState {
    /// Updates the 3-scalar tracker for one outcome on `key_hash`.
    pub fn record(&mut self, key_hash: u64, is_failure: bool) {
        if !is_failure {
            self.last_key_hash = key_hash;
            self.consecutive_failures = 0;
            return;
        }
        if self.last_key_hash == key_hash {
            self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        } else {
            self.last_key_hash = key_hash;
            self.consecutive_failures = 1;
        }
        if self.consecutive_failures > self.peak_consecutive_failures {
            self.peak_consecutive_failures = self.consecutive_failures;
        }
    }
}

const fn mode_tag(mode: InteractionMode) -> u8 {
    match mode {
        InteractionMode::Direct => 1,
        InteractionMode::Request => 2,
    }
}

const fn miss_reason_rank(reason: SeamMissReason) -> u8 {
    match reason {
        SeamMissReason::UnknownInteraction => 1,
        SeamMissReason::DisallowedMode => 2,
        SeamMissReason::StaleBinding => 3,
        SeamMissReason::Revoked => 4,
    }
}

pub(super) fn invalid_input_rule_token(rule: InvalidInputRule) -> String {
    let static_token = match rule {
        InvalidInputRule::Type => Some("type"),
        InvalidInputRule::Const => Some("const"),
        InvalidInputRule::Enum => Some("enum"),
        InvalidInputRule::Minimum => Some("minimum"),
        InvalidInputRule::Maximum => Some("maximum"),
        InvalidInputRule::ExclusiveMinimum => Some("exclusiveMinimum"),
        InvalidInputRule::ExclusiveMaximum => Some("exclusiveMaximum"),
        InvalidInputRule::MinLength => Some("minLength"),
        InvalidInputRule::MaxLength => Some("maxLength"),
        InvalidInputRule::Pattern => Some("pattern"),
        InvalidInputRule::MinItems => Some("minItems"),
        InvalidInputRule::MaxItems => Some("maxItems"),
        InvalidInputRule::UniqueItems => Some("uniqueItems"),
        InvalidInputRule::Items => Some("items"),
        InvalidInputRule::PrefixItems => Some("prefixItems"),
        InvalidInputRule::Required => Some("required"),
        InvalidInputRule::PropertyNames => Some("propertyNames"),
        InvalidInputRule::AdditionalProperties => Some("additionalProperties"),
        InvalidInputRule::AnyOf => Some("anyOf"),
        InvalidInputRule::OneOf => Some("oneOf"),
        InvalidInputRule::AllOf => Some("allOf"),
        InvalidInputRule::Not => Some("not"),
        InvalidInputRule::PayloadTooLarge => Some("payloadTooLarge"),
        InvalidInputRule::PayloadTooDeep => Some("payloadTooDeep"),
        InvalidInputRule::PayloadContainerTooWide => Some("payloadContainerTooWide"),
        InvalidInputRule::PayloadStringTooLong => Some("payloadStringTooLong"),
        InvalidInputRule::PayloadTooManyNodes => Some("payloadTooManyNodes"),
        InvalidInputRule::Codec => Some("codec"),
        _ => None,
    };
    if let Some(token) = static_token {
        return token.to_owned();
    }
    serde_json::to_value(rule)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("{rule:?}"))
}

fn fnv1a_bytes(mut hash: u64, bytes: &[u8]) -> u64 {
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

pub(super) fn fnv1a_surface(
    projection_digest: &str,
    interaction_id: &str,
    alias: &str,
    mode: InteractionMode,
) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    hash = fnv1a_bytes(hash, b"invoked\0");
    hash = fnv1a_bytes(hash, projection_digest.as_bytes());
    hash = fnv1a_bytes(hash, b"\0");
    hash = fnv1a_bytes(hash, interaction_id.as_bytes());
    hash = fnv1a_bytes(hash, b"\0");
    hash = fnv1a_bytes(hash, alias.as_bytes());
    hash = fnv1a_bytes(hash, &[0, mode_tag(mode)]);
    hash
}

pub(super) fn fnv1a_miss(projection_digest: &str, reason: SeamMissReason) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    hash = fnv1a_bytes(hash, b"miss\0");
    hash = fnv1a_bytes(hash, projection_digest.as_bytes());
    hash = fnv1a_bytes(hash, &[0, miss_reason_rank(reason)]);
    hash
}

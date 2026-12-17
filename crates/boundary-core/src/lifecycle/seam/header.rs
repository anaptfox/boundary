use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::super::{
    BindingDigest, BindingManifest, BoundInteraction, InstallationDigest, InstallationId,
    InteractionMode, ObservationError, ProjectionDigest, RealizationId,
};
use crate::{ContractDigest, InteractionId};

/// Declared contract effect classification for one bound interaction and mode.
///
/// Reflects declared contract traits only and makes no claim about unobserved
/// handler side effects.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeclaredEffectClass {
    /// Direct invocation whose declared `changes` footprint is empty.
    ReadOnly,
    /// Direct invocation whose declared `changes` footprint is non-empty.
    DirectMutation,
    /// Request-mode invocation proposing work without applying it directly.
    ControlledRequest,
}

impl DeclaredEffectClass {
    /// Classifies declared contract traits from execution mode and declared `changes`.
    #[must_use]
    pub const fn from_mode_and_changes(mode: InteractionMode, changes: &[String]) -> Self {
        match mode {
            InteractionMode::Request => Self::ControlledRequest,
            InteractionMode::Direct if changes.is_empty() => Self::ReadOnly,
            InteractionMode::Direct => Self::DirectMutation,
        }
    }
}

/// Host-stamped trust classification for a bound caller surface.
///
/// Always stamped by the host at bind time onto the immutable
/// [`SeamIdentityHeader`] and never caller-supplied.
#[derive(
    Clone, Copy, Debug, Default, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize,
)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum TrustTier {
    /// First-party or host-internal caller surface.
    #[default]
    Internal,
    /// Authenticated external or delegated caller surface.
    Authenticated,
    /// Untrusted or unauthenticated caller surface.
    Untrusted,
}

impl TrustTier {
    /// Returns whether this tier represents an untrusted caller surface.
    #[must_use]
    pub const fn is_untrusted(self) -> bool {
        matches!(self, Self::Untrusted)
    }

    /// Returns the stable portable kebab-case token for this trust tier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Internal => "internal",
            Self::Authenticated => "authenticated",
            Self::Untrusted => "untrusted",
        }
    }
}

/// Closed vocabulary of schema validation rule tokens carried on zero-payload
/// invalid-input seam facts.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum InvalidInputRule {
    /// JSON value type mismatch (`type`).
    Type,
    /// Constant value mismatch (`const`).
    Const,
    /// Enumeration mismatch (`enum`).
    Enum,
    /// Numeric lower bound failure (`minimum`).
    Minimum,
    /// Numeric upper bound failure (`maximum`).
    Maximum,
    /// Exclusive numeric lower bound failure (`exclusiveMinimum`).
    ExclusiveMinimum,
    /// Exclusive numeric upper bound failure (`exclusiveMaximum`).
    ExclusiveMaximum,
    /// Minimum string length failure (`minLength`).
    MinLength,
    /// Maximum string length failure (`maxLength`).
    MaxLength,
    /// Regular expression pattern mismatch (`pattern`).
    Pattern,
    /// Minimum array length failure (`minItems`).
    MinItems,
    /// Maximum array length failure (`maxItems`).
    MaxItems,
    /// Array uniqueness failure (`uniqueItems`).
    UniqueItems,
    /// Array element schema failure (`items`).
    Items,
    /// Tuple positional schema failure (`prefixItems`).
    PrefixItems,
    /// Missing required property (`required`).
    Required,
    /// Property name constraint failure (`propertyNames`).
    PropertyNames,
    /// Forbidden or invalid additional property (`additionalProperties`).
    AdditionalProperties,
    /// Disjunctive schema failure (`anyOf`).
    AnyOf,
    /// Exclusive disjunctive schema failure (`oneOf`).
    OneOf,
    /// Conjunctive schema failure (`allOf`).
    AllOf,
    /// Negated schema failure (`not`).
    Not,
    /// Wire payload exceeded `HandoffLimits::max_payload_bytes`.
    PayloadTooLarge,
    /// JSON nesting depth exceeded `HandoffLimits::max_json_depth`.
    PayloadTooDeep,
    /// Array or object width exceeded `HandoffLimits::max_container_entries`.
    PayloadContainerTooWide,
    /// String length exceeded `HandoffLimits::max_string_length`.
    PayloadStringTooLong,
    /// Total JSON node count exceeded `HandoffLimits::max_total_nodes`.
    PayloadTooManyNodes,
    /// Codec or structural boundary rejection without a finer schema keyword.
    Codec,
}

/// Borrowed zero-payload invalid-input diagnostic with a redacted schema path
/// and closed validation rule token.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InvalidInputDiag<'a> {
    /// Redacted schema path (`$.user.age`, `$.<additional>`, `$.items[*].qty`).
    pub schema_path: &'a str,
    /// Closed validation rule token.
    pub rule: InvalidInputRule,
}

impl InvalidInputDiag<'_> {
    /// Converts this borrowed diagnostic into an owned copy.
    #[must_use]
    pub fn to_owned(&self) -> OwnedInvalidInputDiag {
        OwnedInvalidInputDiag {
            schema_path: self.schema_path.to_owned(),
            rule: self.rule,
        }
    }
}

/// Owned counterpart of [`InvalidInputDiag`] for ring buffers and async sinks.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnedInvalidInputDiag {
    /// Redacted schema path (`$.user.age`, `$.<additional>`, `$.items[*].qty`).
    pub schema_path: String,
    /// Closed validation rule token.
    pub rule: InvalidInputRule,
}

impl OwnedInvalidInputDiag {
    /// Borrows this diagnostic as an [`InvalidInputDiag`].
    #[must_use]
    pub fn as_borrowed(&self) -> InvalidInputDiag<'_> {
        InvalidInputDiag {
            schema_path: &self.schema_path,
            rule: self.rule,
        }
    }
}

/// Pre-built immutable identity metadata for one bound interaction and mode.
///
/// Constructed once at bind time and shared via `Arc<SeamIdentityHeader>` for
/// O(1) zero-string-clone sharing into ring buffers and telemetry sinks.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SeamIdentityHeader {
    binding_digest: BindingDigest,
    projection_digest: ProjectionDigest,
    installation_id: InstallationId,
    installation_digest: InstallationDigest,
    alias: String,
    interaction_id: InteractionId,
    expected_contract_digest: ContractDigest,
    actual_contract_digest: ContractDigest,
    mode: InteractionMode,
    realization_id: RealizationId,
    reads: Vec<String>,
    changes: Vec<String>,
    declared_effect_class: DeclaredEffectClass,
    caller_name: Option<String>,
    trust_tier: TrustTier,
}

impl SeamIdentityHeader {
    /// Builds an immutable seam identity header from a validated binding entry.
    ///
    /// # Errors
    /// Returns [`ObservationError`] if the bound interaction is absent from the
    /// manifest's actual program.
    pub fn from_bound(
        manifest: &BindingManifest,
        bound: &BoundInteraction,
        trust_tier: TrustTier,
        caller_name: Option<String>,
    ) -> Result<Self, ObservationError> {
        let descriptor = manifest
            .actual_program()
            .interaction(bound.interaction_id())
            .ok_or_else(|| {
                ObservationError::new("bound interaction is absent from the actual program")
            })?;
        let reads = descriptor.contract().reads().to_vec();
        let changes = descriptor.contract().changes().to_vec();
        let declared_effect_class =
            DeclaredEffectClass::from_mode_and_changes(bound.mode(), &changes);
        Ok(Self {
            binding_digest: manifest.binding_digest().clone(),
            projection_digest: manifest.projection_digest().clone(),
            installation_id: manifest.installation_id().clone(),
            installation_digest: manifest.installation_digest().clone(),
            alias: bound.alias().to_owned(),
            interaction_id: bound.interaction_id().clone(),
            expected_contract_digest: bound.expected_contract_digest().clone(),
            actual_contract_digest: bound.actual_contract_digest().clone(),
            mode: bound.mode(),
            realization_id: bound.realization_id().clone(),
            reads,
            changes,
            declared_effect_class,
            caller_name,
            trust_tier,
        })
    }

    /// Returns the pinned binding digest.
    #[must_use]
    pub const fn binding_digest(&self) -> &BindingDigest {
        &self.binding_digest
    }

    /// Returns the pinned projection digest.
    #[must_use]
    pub const fn projection_digest(&self) -> &ProjectionDigest {
        &self.projection_digest
    }

    /// Returns the host-issued installation identity.
    #[must_use]
    pub const fn installation_id(&self) -> &InstallationId {
        &self.installation_id
    }

    /// Returns the pinned installation artifact digest.
    #[must_use]
    pub const fn installation_digest(&self) -> &InstallationDigest {
        &self.installation_digest
    }

    /// Returns the caller-facing alias.
    #[must_use]
    pub fn alias(&self) -> &str {
        &self.alias
    }

    /// Returns the stable interaction identifier.
    #[must_use]
    pub const fn interaction_id(&self) -> &InteractionId {
        &self.interaction_id
    }

    /// Returns the expected projection contract digest.
    #[must_use]
    pub const fn expected_contract_digest(&self) -> &ContractDigest {
        &self.expected_contract_digest
    }

    /// Returns the actual installed contract digest.
    #[must_use]
    pub const fn actual_contract_digest(&self) -> &ContractDigest {
        &self.actual_contract_digest
    }

    /// Returns the execution mode.
    #[must_use]
    pub const fn mode(&self) -> InteractionMode {
        self.mode
    }

    /// Returns the host-issued realization identity.
    #[must_use]
    pub const fn realization_id(&self) -> &RealizationId {
        &self.realization_id
    }

    /// Returns the declared read footprints.
    #[must_use]
    pub fn reads(&self) -> &[String] {
        &self.reads
    }

    /// Returns the declared change footprints.
    #[must_use]
    pub fn changes(&self) -> &[String] {
        &self.changes
    }

    /// Returns the declared effect class derived from mode and declared `changes`.
    #[must_use]
    pub const fn declared_effect_class(&self) -> DeclaredEffectClass {
        self.declared_effect_class
    }

    /// Returns the optional host-stamped caller surface name.
    #[must_use]
    pub fn caller_name(&self) -> Option<&str> {
        self.caller_name.as_deref()
    }

    /// Returns the unforgeable host-stamped trust tier.
    #[must_use]
    pub const fn trust_tier(&self) -> TrustTier {
        self.trust_tier
    }
}

pub(crate) fn build_seam_headers(
    manifest: &BindingManifest,
    trust_tier: TrustTier,
    caller_name: Option<&str>,
) -> Vec<Arc<SeamIdentityHeader>> {
    let mut headers = Vec::with_capacity(manifest.interactions().len());
    for bound in manifest.interactions() {
        if let Ok(header) = SeamIdentityHeader::from_bound(
            manifest,
            bound,
            trust_tier,
            caller_name.map(str::to_owned),
        ) {
            headers.push(Arc::new(header));
        }
    }
    headers
}

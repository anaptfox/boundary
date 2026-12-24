use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    InteractionDescriptor, PortableSchema, ProgramError, ProgramErrorCode, hash_json_digest,
    lifecycle::{RealizationId, RequestControlDigest},
};

const HOST_REQUEST_DOMAIN: &str = "boundary.host-request/v1";

/// Portable identity required to expose a request realization across hosts.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestIdentity {
    control_digest: RequestControlDigest,
    preview_schema: PortableSchema,
}

impl RequestIdentity {
    /// Creates the exact control and proposal-schema identity for a request capability.
    #[must_use]
    pub const fn new(control_digest: RequestControlDigest, preview_schema: PortableSchema) -> Self {
        Self {
            control_digest,
            preview_schema,
        }
    }

    /// Derives the identity for a request the host records itself, without Control.
    ///
    /// The digest covers the interaction ID, contract digest, realization ID
    /// and preview schema, so a changed realization or schema changes it.
    ///
    /// # Errors
    ///
    /// Returns [`ProgramError`] when the preview schema has no canonical JSON form.
    pub fn for_host(
        interaction: &InteractionDescriptor,
        realization_id: &RealizationId,
        preview_schema: PortableSchema,
    ) -> Result<Self, ProgramError> {
        let digest = hash_json_digest(
            HOST_REQUEST_DOMAIN,
            &json!({
                "interactionId": interaction.contract().id().as_str(),
                "contractDigest": interaction.contract_digest().as_str(),
                "realizationId": realization_id.as_str(),
                "previewSchema": preview_schema,
            }),
        )?;
        let control_digest = RequestControlDigest::parse(digest).map_err(|error| {
            ProgramError::new(
                ProgramErrorCode::InvalidDigest,
                "controlDigest",
                error.to_string(),
            )
        })?;
        Ok(Self::new(control_digest, preview_schema))
    }

    /// Returns the exact control identity.
    #[must_use]
    pub const fn control_digest(&self) -> &RequestControlDigest {
        &self.control_digest
    }

    /// Returns the schema for public proposal data.
    #[must_use]
    pub const fn preview_schema(&self) -> &PortableSchema {
        &self.preview_schema
    }
}

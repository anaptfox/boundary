#![doc = "Native Rust foundations for interaction-first software."]
#![forbid(unsafe_code)]

mod codec;
pub mod control;
pub mod evidence;
pub mod handoff;
mod interaction;
pub mod lifecycle;
pub mod observations;
pub mod plan;
mod program;

/// Optional helpers for verifying schemas, observations, and crash recovery.
#[cfg(feature = "test-util")]
pub mod testing;

pub use codec::{
    DeclaredErrorCodec, EmptyObjectCodec, JsonCodec, NoError, PortableFault, WireCodec, WireError,
};
pub use interaction::{
    ChangeFootprint, ChangesState, EffectClass, FootprintParts, Handler, InputArity, Interaction,
    InteractionDocs, ReadFootprint, ReadOnly,
};
pub(crate) use program::hash_json_digest;
pub use program::{
    __valid_interaction_id, AuthorityDimensions, AuthorityVerdict, ChangeKind, Compatibility,
    ContractAuthorityDiff, ContractChange, ContractDelta, ContractDigest, Draft, DraftDigest,
    IndeterminateReason, InteractionContract, InteractionContractBuilder, InteractionDescriptor,
    InteractionDescriptorBuilder, InteractionDocumentation, InteractionId, PortableSchema, Program,
    ProgramBuilder, ProgramDigest, ProgramError, ProgramErrorCode, ProjectionAuthorityDiff,
    ProjectionDiffEntry, ProjectionInteractionDiff, ProjectionMode, ProjectionModeSet,
    SanitizedSchemaViolation, SchemaType, SchemaValidationRule, StaticInteractionId,
    canonical_json, classify_contract_diff, classify_projection_diff,
    classify_projection_modes_diff, contract_changes, contract_compatibility, footprint_subsumes,
    parse_portable_json, project_schema_validation_failure, resolve_footprints,
    try_resolve_footprints, validate_footprint_placeholders,
};

#[cfg(feature = "derive")]
pub use boundary_macros::{Fault, Interaction};

#![doc = "Native Rust foundations for interaction-first software."]
//!
//! The crate root holds the portable laws: contracts, installations, bindings,
//! handoff, Control, plans, and observations. It embeds no runtime or
//! transport. Everything that does is a module behind a feature of the same
//! name, so a host compiles only what it asks for.
// Only the C interface may opt out, and only when a host builds it.
#![cfg_attr(not(feature = "ffi"), forbid(unsafe_code))]
#![deny(unsafe_code)]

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

/// Per-user local bus that resolves Reach records.
#[cfg(feature = "bus")]
pub mod bus;
/// Synchronous C ABI over the checked lifecycle; its contract is `include/boundary.h`.
#[cfg(feature = "ffi")]
#[allow(unsafe_code)]
#[deny(unsafe_op_in_unsafe_fn)]
pub mod ffi;
/// Model Context Protocol server over reachable interactions.
#[cfg(feature = "mcp")]
pub mod mcp;
/// WebAssembly guest realizations run by wasmtime.
#[cfg(feature = "plugin")]
pub mod plugin;
/// Reach records, HTTP framing, and the blocking client.
#[cfg(feature = "reach")]
pub mod reach;
/// Bounded outcome counts and boundary-debt reports.
#[cfg(feature = "telemetry")]
pub mod telemetry;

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

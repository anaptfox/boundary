//! Version 1 transport-neutral invocation and outcome boundary.

mod bounds;
mod client;
mod observation;
mod protocol;
mod server;
pub(crate) use protocol::{input_is_valid, validate_outcome, validate_response};

pub use bounds::{
    DEFAULT_MAX_CONTAINER_ENTRIES, DEFAULT_MAX_JSON_DEPTH, DEFAULT_MAX_PAYLOAD_BYTES,
    DEFAULT_MAX_STRING_LENGTH, DEFAULT_MAX_TOTAL_NODES, HandoffBoundsError, HandoffLimits,
    guard_raw_wire_bytes, guard_raw_wire_str, guard_untrusted_value, parse_bounded_json,
};
pub use client::{
    HandoffTransport, RemoteCallError, RemoteCaller, RemoteRequestError, TransportFault,
};
pub use protocol::{
    HandoffDiagnosticCode, HandoffError, HandoffFaultCause, HandoffInvocation, HandoffOutcome,
    HandoffRequestMeta, HandoffResult, HandoffValidationIssue,
};
pub use server::{CheckedHandoff, checked_handoff, checked_handoff_with_limits};

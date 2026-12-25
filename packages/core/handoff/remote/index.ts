export {
  AdapterError,
  httpStatusForRejectionCode,
  isConflictRejectionCode,
  isDomainErrorFor,
  RemoteDomainError,
  RemoteInvocationError,
  RemoteProtocolRejection,
  RemoteExecutionError,
  RemoteProtocolError,
  type AdapterDiagnosticCode,
  type InteractionDeclaredError,
  type ProtocolRejectionCode,
  type ProtocolRejectionHttpStatus,
  type RemoteInteractionDomainError,
  type RemoteInteractionError,
  type RemoteProtocolRejectionOptions,
} from "./errors";

export {
  compileHandoffExposure,
  executeSerializedInvocation,
  statusForRemoteResult,
  type ExposedInteraction,
  type Exposure,
  type InteractionHasInput,
  type InteractionInput,
  type InteractionOutput,
  type RemoteCallResult,
  type SerializedInvocation,
} from "./remote";

export {
  compileBindingResolution,
  modeForHandle,
  interactionKey,
  snapshotProjectedHandle,
  type AnyProjectedInteractionHandle,
  type BindingResolution,
  type ProjectionResolution,
  type ResolvedBindingInteraction,
  type ResolvedProjectionInteraction,
} from "./resolution";


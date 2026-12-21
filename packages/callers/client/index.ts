export {
  createProjectionClient,
  handlesFromBinding,
  pinProjectionReferences,
  createInvocationState,
  createProposalInteraction,
  type ClientRequestOptions,
  type HandlesFromBinding,
  type ProjectionClient,
  type AuthorizedStatusReader,
  type InteractionPhase,
  type InvocationState,
  type InvocationStateOptions,
  type InvocationStateSnapshot,
  type ProposalInteraction,
  type ProposalStatusSnapshot,
} from "./client";

export {
  createRemoteSession,
  RemoteSessionError,
  type RemoteSession,
  type RemoteSessionFailureCode,
  type RemoteSessionInvokeOptions,
  type RemoteSessionOptions,
  type RemoteSessionSelection,
  type SessionFailure,
  type WaitOptions,
} from "./remote-session";

export {
  createInteractionCacheScope,
  footprintsFor,
  indexInteractionFootprints,
  invalidateReadsForChange,
  invalidateReadsForObservation,
  refreshReadsForClient,
  isReadInteraction,
  mountRead,
  peekFootprints,
  readInvalidatedBy,
  watchInteraction,
  type FootprintSource,
  type InteractionCacheScope,
  type InteractionFootprint,
  type InteractionRead,
  type InteractionReadError,
  type InteractionReadSnapshot,
  type WatchInteractionOptions,
} from "./cache";

export { subscribeToObservations, type ObservationSubscription, type ObservationClientOptions } from "./observations";

export {
  normalizeInspectResult,
  type ClientInspectEnvelope,
  type ClientInspectOptions,
  type ClientInspectResult,
  type ClientInvokeFraming,
  type ClientTransport,
  type NormalizedInspectResult,
} from "./transport";

export {
  AdapterError,
  isDomainErrorFor,
  RemoteDomainError,
  RemoteInvocationError,
  RemoteProtocolRejection,
  RemoteExecutionError,
  RemoteProtocolError,
  type AdapterDiagnosticCode,
  type InteractionDeclaredError,
  type RemoteInteractionDomainError,
  type RemoteInteractionError,
} from "@foxworth/boundary/handoff";

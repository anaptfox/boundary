export {
  canSafelyRetry,
  createRequestId,
  envelopeFromDirectOutcome,
  envelopeFromHandoffOutcome,
  errorEnvelope,
  isPolicyDeny,
  mapBoundaryCertainty,
  okEnvelope,
  shouldHaltTurn,
  type HarnessAction,
  type HarnessActionKind,
  type HarnessDelivery,
  type HarnessEnvelope,
  type HarnessErrorDisposition,
  type HarnessErrorEnvelope,
  type HarnessFailureEnvelope,
  type HarnessRetryPolicy,
  type HarnessSuccessEnvelope,
  type HarnessWarning,
  type OutcomeEnvelopeOptions,
} from "./envelopes";

export {
  createHookRunner,
  type HarnessHook,
  type HarnessHookContext,
  type HookRunner,
} from "./hooks";

export {
  createRevisionStore,
  type RevisionMutateOptions,
  type RevisionState,
  type RevisionStore,
  type RevisionStoreOptions,
  type RevisionWaitOptions,
} from "./cas";

export {
  createFieldDeltaTracker,
  createObservationBus,
  formatEventCursor,
  isLagEvent,
  parseEventCursor,
  type FieldDeltaTracker,
  type HarnessEvent,
  type HarnessLagEvent,
  type HarnessLagReason,
  type ObservationBus,
  type ObservationBusEntry,
  type ObservationBusOptions,
  type ObservationSseOptions,
  type ObservationSubscribeOptions,
  type ParsedEventCursor,
} from "./events";

export {
  createDiscoveryCatalog,
  createTypedToolOutput,
  truncateToolOutput,
  type DiscoveryCatalog,
  type DiscoveryCatalogOptions,
  type DiscoveryNarrowOptions,
  type DiscoverySearchOptions,
  type HarnessDiscoveryDetail,
  type HarnessDiscoverySummary,
  type SpilledArtifactRef,
  type SpillFormat,
  type SpillSink,
  type SpillWriteRequest,
  type TruncateToolOutputOptions,
  type TypedToolMedia,
  type TypedToolOutput,
  type TypedToolUiCard,
  type TypedToolUiCardField,
} from "./discovery";

export {
  fetchRemoteDiscoveryCatalog,
  type RemoteDiscoveryCatalogOptions,
} from "./remote-discovery";

export {
  computeGrantSnapshotDigest,
  createGrantRegistry,
  createGrantRevocationGuard,
  hashGrantToken,
  validateGrantPresentation,
  type AuthenticatedGrant,
  type AuthenticateGrantRequest,
  type AuthorizeGrantRequest,
  type AuthorizeGrantResult,
  type CreateGrantInput,
  type DerivedGrantBinding,
  type GrantAuthorizer,
  type GrantPresentation,
  type GrantPreset,
  type GrantRecord,
  type GrantRegistry,
  type GrantRegistryOptions,
  type GrantScope,
} from "./grants";

export {
  bindMessagePortFetch,
  createMessagePortFetch,
  type PortableMessagePort,
  type ServerFetch,
} from "./message-port";

export {
  bearerTokenFrom,
  capabilitiesHeaderName,
  expectedBindingDigestHeader,
  constantTimeStringEquals,
  createTokenOwnerAuth,
  isOriginAllowed,
  locationHeaderName,
  negotiateCapabilities,
  parseClientCapabilities,
  type AllowedOrigins,
  type ClientCapabilities,
  type NegotiatedCapabilities,
  type ServerCapabilities,
} from "./capabilities";

export {
  createHarnessServer,
  type CreateHarnessServerOptions,
  type HarnessCallerIdentity,
  type HarnessHealth,
  type HarnessRequestContext,
  type HarnessServer,
} from "./server";

export {
  grantAccess,
  ownerAccess,
  trustedLocalAccess,
  type HarnessAccess,
  type HarnessAccessRequest,
  type HarnessAccessResolver,
  type HarnessOperation,
  type HarnessOwnerIdentity,
} from "./access";

export {
  createHarnessClient,
  createRemoteSessionTransport,
  HarnessInvocationError,
  type HarnessClient,
  type HarnessClientOptions,
  type HarnessInvokeOptions,
  type HarnessSurfaceWaitOptions,
  type RemoteSessionTransport,
  type RemoteSessionTransportOptions,
} from "./client";

export {
  createRemoteDoor,
  type RemoteDoor,
  type RemoteDoorOptions,
} from "./remote-door";
export {
  createRemoteDoorClient,
  type RemoteDoorClient,
  type RemoteDoorClientOptions,
  type RemoteDoorEventOptions,
  type RemoteDoorRequestOptions,
  type RemoteDoorScopeOptions,
} from "./remote-door-client";
export {
  type CoarsePresenceSnapshot,
  type CoarsePresenceState,
  type RemoteCapture,
  type RemoteCaptureInput,
  type RemoteCaptureReceipt,
  type RemoteDecision,
  type RemoteDecisionInput,
  type RemoteDecisionReceipt,
  type RemoteDisplayEvent,
  type RemoteEventPage,
  type RemoteProposal,
  type RemoteProposalInput,
  type RemoteProposalInspection,
  type RemoteProposalStatus,
} from "./remote-door-protocol";

export {
  createTwoPhaseAcceptance,
  type TwoPhaseAcceptance,
  type TwoPhaseAcceptanceOptions,
  type TwoPhaseApplyInput,
  type TwoPhasePreviewResult,
} from "./acceptance";

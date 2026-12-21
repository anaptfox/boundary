/** `@foxworth/boundary/handoff`: the checked, host-neutral invocation seam. */
export {
  DEFAULT_HANDOFF_LIMITS,
  guardRawWireBytes,
  guardUntrustedPayload,
  validateHandoffLimits,
  type HandoffLimits,
  type HandoffLimitsInput,
} from "./bounds";
export { validateProjectionBindingManifest } from "./manifest";
export { validateHandoffInvocation, validateHandoffOutcome, validateHandoffOutcomeAgainstManifest, validateHandoffResponse } from "./messages";
export { executeHandoff, createHandoffInvocation, createCheckedHandoff } from "./execute";
export {
  createHandoffDispatcher,
  rejectionToError,
  type CreateHandoffDispatcherOptions,
  type HandoffBindingSlot,
  type HandoffContextResolver,
  type HandoffDispatcher,
  type HandoffDispatchResult,
  type HandoffRejection,
  type HandoffTarget,
} from "./dispatcher";
export { HandoffError, type HandoffDiagnosticCode } from "./errors";
export type {
  CheckedHandoff,
  HandoffBindingInvocation,
  HandoffExecutable,
  HandoffFaultCause,
  HandoffInvocation,
  HandoffOutcome,
  HandoffRequestMeta,
  HandoffResolvedInteraction,
  HandoffResult,
  HandoffValidationIssue,
} from "./types";
export type {
  ProjectionBindingManifest,
  ProjectionBindingInteraction,
} from "@foxworth/boundary/program";

// Adapter authors use the handoff boundary for protocol resolution and execution helpers.

export * from "./remote/index";

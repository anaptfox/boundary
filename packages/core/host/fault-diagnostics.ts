import type { InteractionFaultCause, InteractionFaultCertainty } from "./errors";
import type { InteractionMode, MaybePromise, RealizationId } from "./types";

export type HostFaultDiagnostic = Readonly<{
  readonly interactionId: string;
  readonly mode: InteractionMode;
  readonly cause: InteractionFaultCause;
  readonly certainty: InteractionFaultCertainty;
  readonly error: unknown;
}>;

export type HostFaultEvent<Context = unknown> = HostFaultDiagnostic &
  Readonly<{
    readonly realizationId: RealizationId;
    readonly context: Context;
  }>;

export type HostFaultListener<Context = unknown> = (
  diagnostic: HostFaultEvent<Context>,
) => MaybePromise<void>;

const hostFaultDiagnostics = new WeakMap<object, HostFaultDiagnostic>();

/** @internal Record host-side diagnostic metadata in a side-table WeakMap without touching wire objects. */
export function recordHostFaultDiagnostic(
  outcomeOrFault: object,
  diagnostic: HostFaultDiagnostic,
): void {
  if (outcomeOrFault !== null && typeof outcomeOrFault === "object") {
    hostFaultDiagnostics.set(outcomeOrFault, diagnostic);
  }
}

/** @internal Copy a previously recorded host fault diagnostic onto a derived local outcome or InteractionFault. */
export function copyHostFaultDiagnostic(
  source: object,
  target: object,
): void {
  const diagnostic = getHostFaultDiagnostic(source);
  if (diagnostic !== undefined) {
    hostFaultDiagnostics.set(target, diagnostic);
  }
}

/**
 * Inspect host-side fault diagnostic details attached to a local
 * `RawInvocationOutcome`, `DirectOutcome` / `RequestOutcome`, or `InteractionFault`.
 *
 * Returns `undefined` for wire-copied, JSON-parsed, `structuredClone`d, or
 * `executeHandoff` outcomes so host errors never leak across trust boundaries.
 */
export function getHostFaultDiagnostic(
  outcomeOrFault: unknown,
): HostFaultDiagnostic | undefined {
  if (outcomeOrFault === null || typeof outcomeOrFault !== "object") {
    return undefined;
  }
  return hostFaultDiagnostics.get(outcomeOrFault);
}

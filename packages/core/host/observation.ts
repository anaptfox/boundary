import {
  normalizeJson,
  scopedObservationFootprints,
  validateInvocationObservation,
  type InvocationObservation,
  type JsonValue,
  type RawInvocationOutcome,
} from "@foxworth/boundary/program";
import type { InteractionFaultCause } from "./errors";
import type { MaybePromise } from "./types";

export type InvocationDenialDetail = Readonly<{
  code: string;
  reason?: string;
}>;

export type InvocationFaultDetail = Readonly<{
  cause: InteractionFaultCause;
  diagnostic?: unknown;
}>;

/** Host-local detail delivered alongside a portable InvocationObservation; never enters wire envelopes. */
export type InvocationObservationDetail = Readonly<{
  denial?: InvocationDenialDetail;
  fault?: InvocationFaultDetail;
}>;

export type HostObservationContext = Readonly<{
  denialReason?: string;
  faultDiagnostic?: unknown;
}>;

/**
 * Host-held observer; publication is awaited and failures cannot change execution truth.
 * @deprecated Prefer `SeamTap` (zero-payload synchronous telemetry) and `AuditSink` (live-context audit)
 * with explicit `toInvocationObservation(fact, correlation?)` conversion.
 */
export interface InvocationObserver<Context> {
  publish(
    event: InvocationObservation,
    detail?: InvocationObservationDetail,
  ): MaybePromise<void>;
  correlate?(context: Context): JsonValue;
}

export function snapshotObserver<Context>(
  observer: InvocationObserver<Context> | undefined,
): InvocationObserver<Context> | undefined {
  if (observer === undefined) return undefined;
  const { publish, correlate } = observer;
  if (
    typeof publish !== "function" ||
    (correlate !== undefined && typeof correlate !== "function")
  ) {
    throw new TypeError("invalid invocation observer");
  }
  return Object.freeze({
    publish: publish.bind(observer),
    ...(correlate === undefined ? {} : { correlate: correlate.bind(observer) }),
  });
}

export function observationCorrelation<Context>(
  observer: InvocationObserver<Context> | undefined,
  context: Context,
): JsonValue | undefined {
  try {
    return observer?.correlate === undefined
      ? undefined
      : normalizeJson(observer.correlate(context));
  } catch {
    return undefined;
  }
}

export async function publishObservation<Context>(
  observer: InvocationObserver<Context> | undefined,
  outcome: RawInvocationOutcome,
  reads: readonly string[],
  changes: readonly string[],
  correlation: JsonValue | undefined,
  input?: JsonValue,
  hostDetail?: HostObservationContext,
): Promise<void> {
  if (observer === undefined) return;
  const { result, ...identity } = outcome;
  const scoped = input === undefined ? {} : scopedObservationFootprints(reads, changes, input);
  const detail: InvocationObservationDetail | undefined =
    result.kind === "denied"
      ? Object.freeze({
          denial: Object.freeze({
            code: result.code,
            ...(hostDetail?.denialReason === undefined
              ? {}
              : { reason: hostDetail.denialReason }),
          }),
        })
      : result.kind === "fault"
        ? Object.freeze({
            fault: Object.freeze({
              cause: result.cause as InteractionFaultCause,
              ...(hostDetail?.faultDiagnostic === undefined
                ? {}
                : { diagnostic: hostDetail.faultDiagnostic }),
            }),
          })
        : undefined;
  try {
    const observation = validateInvocationObservation({
      version: 1,
      ...identity,
      resultKind: result.kind,
      reads,
      changes,
      ...scoped,
      ...(correlation === undefined ? {} : { correlation }),
    });
    await (detail === undefined
      ? observer.publish(observation)
      : observer.publish(observation, detail));
  } catch {
    // The host owns delivery/replay. Publication is not execution or verification.
  }
}

import type { InvocationCertainty, JsonValue } from "@foxworth/boundary/program";
import type {
  AnyInteractionDefinition,
  DefinitionErrors,
  DefinitionOutput,
  ErrorValues,
} from "./types";

/**
 * An opaque result issued by the exact native binding that dispatched it.
 *
 * Native dispatchers receive the factory on `NativeDispatchRequest.outcomes`.
 * Plain outcome-shaped objects are ordinary output values; they cannot change
 * lifecycle certainty or claim a declared error or denial.
 */
export interface NativeDispatchOutcome<
  Definition extends AnyInteractionDefinition = AnyInteractionDefinition,
> {
  readonly [nativeDispatchOutcomeType]?: Definition;
}

/** Factory available only on one installed native dispatch request. */
export interface NativeDispatchOutcomes<
  Definition extends AnyInteractionDefinition = AnyInteractionDefinition,
> {
  returned(value: DefinitionOutput<Definition>): NativeDispatchOutcome<Definition>;
  declared<Code extends keyof DefinitionErrors<Definition> & string>(
    code: Code,
    details: ErrorValues<DefinitionErrors<Definition>>[Code],
  ): NativeDispatchOutcome<Definition>;
  denied(code: string, reason?: string): NativeDispatchOutcome<Definition>;
  notStarted(diagnostic?: unknown): NativeDispatchOutcome<Definition>;
  notCompleted(diagnostic?: unknown): NativeDispatchOutcome<Definition>;
  unknown(diagnostic?: unknown): NativeDispatchOutcome<Definition>;
}

type NativeDispatchOutcomeRecord =
  | Readonly<{ kind: "returned"; value: unknown }>
  | Readonly<{ kind: "declared-error"; code: string; details: JsonValue }>
  | Readonly<{ kind: "denied"; code: string; reason?: string }>
  | Readonly<{
      kind: "fault";
      certainty: Exclude<InvocationCertainty, "completed">;
      diagnostic?: unknown;
    }>;

declare const nativeDispatchOutcomeType: unique symbol;

const capturedRecords = new WeakMap<object, NativeDispatchOutcomeRecord>();

export function createNativeDispatchOutcomes<
  Definition extends AnyInteractionDefinition = AnyInteractionDefinition,
>() {
  // Only this dispatch's capture closure can recognize its tokens. Neither the
  // capture function nor the registry crosses into the installed dispatcher.
  const records = new WeakMap<object, NativeDispatchOutcomeRecord>();
  function issue(record: NativeDispatchOutcomeRecord): NativeDispatchOutcome<Definition> {
    const outcome = Object.freeze({});
    records.set(outcome, record);
    return outcome as NativeDispatchOutcome<Definition>;
  }
  function capture(value: unknown): object | undefined {
    if (value === null || typeof value !== "object") return undefined;
    const record = records.get(value);
    if (!record) return undefined;
    const captured = Object.freeze({});
    capturedRecords.set(captured, record);
    return captured;
  }

  const outcomes: NativeDispatchOutcomes<Definition> = {
    returned(value: DefinitionOutput<Definition>) {
      return issue(Object.freeze({ kind: "returned", value }));
    },
    declared<Code extends keyof DefinitionErrors<Definition> & string>(
      code: Code,
      details: ErrorValues<DefinitionErrors<Definition>>[Code],
    ) {
      return issue(
        Object.freeze({ kind: "declared-error", code, details }),
      );
    },
    denied(code: string, reason?: string) {
      return issue(
        Object.freeze({
          kind: "denied",
          code,
          ...(typeof reason === "string" ? { reason } : {}),
        }),
      );
    },
    notStarted(diagnostic?: unknown) {
      return issue(
        Object.freeze({
          kind: "fault",
          certainty: "not-started",
          ...(diagnostic === undefined ? {} : { diagnostic }),
        }),
      );
    },
    notCompleted(diagnostic?: unknown) {
      return issue(
        Object.freeze({
          kind: "fault",
          certainty: "not-completed",
          ...(diagnostic === undefined ? {} : { diagnostic }),
        }),
      );
    },
    unknown(diagnostic?: unknown) {
      return issue(
        Object.freeze({
          kind: "fault",
          certainty: "unknown",
          ...(diagnostic === undefined ? {} : { diagnostic }),
        }),
      );
    },
  };
  return { outcomes: Object.freeze(outcomes), capture };
}

export function nativeDispatchOutcomeRecord(
  value: unknown,
): NativeDispatchOutcomeRecord | undefined {
  return value !== null && typeof value === "object"
    ? capturedRecords.get(value)
    : undefined;
}

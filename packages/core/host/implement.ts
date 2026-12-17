import { stampDiagnosticProvenance } from "@foxworth/boundary/program";
import { snapshotDefinitions } from "./definition-snapshot";
import { HostError, rejectWithForeignInstanceCheck } from "./errors";
import type {
  AnyInteractionDefinition,
  ImplementationMap,
  InteractionDefinitions,
  InteractionImplementations,
} from "./types";

type ImplementationMetadata = Readonly<{
  definitions: Readonly<Record<string, AnyInteractionDefinition>>;
  functions: ReadonlyMap<string, (...args: any[]) => unknown>;
}>;

const implementationMetadata = new WeakMap<object, ImplementationMetadata>();

type ExactImplementations<
  Definitions extends InteractionDefinitions,
  Context,
  Candidate extends ImplementationMap<Definitions, Context>,
> = Candidate &
  Record<Exclude<keyof Candidate, keyof Definitions>, never>;

export function implementInteractions<
  const Definitions extends InteractionDefinitions,
  Context = void,
  const Candidate extends ImplementationMap<Definitions, Context> =
    ImplementationMap<Definitions, Context>,
>(
  definitions: Definitions,
  implementations: ExactImplementations<Definitions, Context, Candidate>,
): InteractionImplementations<Definitions, Context> {
  const snapshot = snapshotDefinitions(definitions);
  if (
    implementations === null ||
    typeof implementations !== "object" ||
    Array.isArray(implementations)
  ) {
    throw new HostError(
      "INVALID_IMPLEMENTATION",
      "implementations",
      "implementations must be a plain closed record",
    );
  }
  const implementationKeys = Reflect.ownKeys(implementations);
  const definitionKeys = Object.keys(snapshot);
  const invalidKey = implementationKeys.find((key) => typeof key !== "string");
  if (invalidKey !== undefined) {
    throw new HostError(
      "INVALID_IMPLEMENTATION",
      "implementations",
      "implementation keys must be strings",
    );
  }
  const actualKeys = implementationKeys as string[];
  const missing = definitionKeys.filter((key) => !actualKeys.includes(key));
  const extra = actualKeys.filter((key) => !definitionKeys.includes(key));
  if (missing.length > 0 || extra.length > 0) {
    throw new HostError(
      "IMPLEMENTATION_COVERAGE_MISMATCH",
      "implementations",
      `implementation coverage mismatch (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
    );
  }
  const functions = new Map<string, (...args: any[]) => unknown>();
  for (const key of definitionKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(implementations, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      throw new HostError(
        "INVALID_IMPLEMENTATION",
        `implementations.${key}`,
        "implementations must be enumerable data properties",
      );
    }
    if (typeof descriptor.value !== "function") {
      throw new HostError(
        "INVALID_IMPLEMENTATION",
        `implementations.${key}`,
        "each interaction implementation must be a function",
      );
    }
    functions.set(key, descriptor.value as (...args: any[]) => unknown);
  }
  const value = stampDiagnosticProvenance(
    {},
    "InteractionImplementations",
  ) as InteractionImplementations<Definitions, Context>;
  Object.freeze(value);
  implementationMetadata.set(value, {
    definitions: snapshot,
    functions,
  });
  return value;
}

export function metadataForImplementations(
  value: unknown,
): ImplementationMetadata {
  const metadata = value !== null && typeof value === "object"
    ? implementationMetadata.get(value)
    : undefined;
  if (!metadata) {
    rejectWithForeignInstanceCheck(
      "FOREIGN_IMPLEMENTATIONS",
      "implementations",
      "an authentic InteractionImplementations value is required",
      value,
      "InteractionImplementations",
    );
  }
  return metadata;
}

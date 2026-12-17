import {
  footprintSubsumes,
  resolveFootprints,
  type InteractionContract,
  type JsonValue,
} from "@foxworth/boundary/program";

/** Runtime resource touches recorded while executing a realization. */
export type ObservedFootprintTouches = Readonly<{
  reads: readonly string[];
  writes: readonly string[];
}>;

/** Shadow verification report comparing declared footprints to runtime touches. */
export type FootprintVerificationReport = Readonly<{
  interactionId: string;
  status: "exact" | "over-declared" | "violation";
  sound: boolean;
  resolvedReads: readonly string[];
  resolvedChanges: readonly string[];
  actualReads: readonly string[];
  actualWrites: readonly string[];
  undeclaredReads: readonly string[];
  undeclaredWrites: readonly string[];
  overDeclaredReads: readonly string[];
  overDeclaredWrites: readonly string[];
}>;

function uniqueSorted(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}

/**
 * Compare an interaction's declared `reads`/`changes` (resolved fail-closed against `input`)
 * against the concrete resources touched during execution.
 * Diagnostic-only unless the host opts into rejecting violations in tests or CI.
 */
export function verifyFootprint(
  contract: Pick<InteractionContract, "id" | "reads" | "changes">,
  input: JsonValue,
  actual: ObservedFootprintTouches,
): FootprintVerificationReport {
  const resolvedReads = resolveFootprints(contract.reads, input);
  const resolvedChanges = resolveFootprints(contract.changes, input);
  const actualReads = uniqueSorted(actual.reads);
  const actualWrites = uniqueSorted(actual.writes);

  const undeclaredReads = actualReads.filter(
    (resource) => !resolvedReads.some((declared) => footprintSubsumes(declared, resource)),
  );
  const undeclaredWrites = actualWrites.filter(
    (resource) => !resolvedChanges.some((declared) => footprintSubsumes(declared, resource)),
  );
  const overDeclaredReads = resolvedReads.filter(
    (declared) => !actualReads.some((resource) => footprintSubsumes(declared, resource)),
  );
  const overDeclaredWrites = resolvedChanges.filter(
    (declared) => !actualWrites.some((resource) => footprintSubsumes(declared, resource)),
  );

  const sound = undeclaredReads.length === 0 && undeclaredWrites.length === 0;
  const status = !sound
    ? "violation"
    : overDeclaredReads.length > 0 || overDeclaredWrites.length > 0
      ? "over-declared"
      : "exact";

  return Object.freeze({
    interactionId: contract.id,
    status,
    sound,
    resolvedReads: Object.freeze([...resolvedReads]),
    resolvedChanges: Object.freeze([...resolvedChanges]),
    actualReads,
    actualWrites,
    undeclaredReads: Object.freeze(undeclaredReads),
    undeclaredWrites: Object.freeze(undeclaredWrites),
    overDeclaredReads: Object.freeze(overDeclaredReads),
    overDeclaredWrites: Object.freeze(overDeclaredWrites),
  });
}

/** Convenience helper that records `read`/`write` touches around one invocation. */
export interface FootprintTracker {
  read(resource: string): void;
  write(resource: string): void;
  snapshot(): ObservedFootprintTouches;
}

export function createFootprintTracker(): FootprintTracker {
  const reads: string[] = [];
  const writes: string[] = [];
  return {
    read(resource: string) {
      reads.push(resource);
    },
    write(resource: string) {
      writes.push(resource);
    },
    snapshot() {
      return Object.freeze({
        reads: uniqueSorted(reads),
        writes: uniqueSorted(writes),
      });
    },
  };
}

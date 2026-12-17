import {
  footprintSubsumes,
  resolveFootprints,
  type InteractionContract,
  type JsonValue,
} from "@foxworth/boundary/program";

const utf8Encoder = new TextEncoder();

function compareUtf8(left: string, right: string): number {
  if (left === right) return 0;
  const units = Math.min(left.length, right.length);
  for (let index = 0; index < units; index += 1) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a >= 0x80 || b >= 0x80) break;
    if (a !== b) return a - b;
  }
  const a = utf8Encoder.encode(left);
  const b = utf8Encoder.encode(right);
  const len = Math.min(a.length, b.length);
  for (let index = 0; index < len; index += 1) {
    if (a[index]! !== b[index]!) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

/** Runtime resource touches recorded while executing a realization. */
export type ObservedFootprintTouches = Readonly<{
  reads: readonly string[];
  writes: readonly string[];
}>;

/** Minimal outcome shape used to distinguish valid early exits from dead-branch over-declarations. */
export type FootprintOutcomeHint = Readonly<{
  kind: "returned" | "proposed" | "declared-error" | "denied" | "fault";
}>;

export type VerifyFootprintOptions = Readonly<{
  outcome?: FootprintOutcomeHint;
}>;

/** Shadow verification report comparing declared footprints to runtime touches. */
export type FootprintVerificationReport = Readonly<{
  interactionId: string;
  status: "exact" | "early-exit" | "over-declared" | "violation";
  sound: boolean;
  earlyExit: boolean;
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
  return Object.freeze([...new Set(values)].sort(compareUtf8));
}

function isEarlyExitOutcome(outcome: FootprintOutcomeHint | undefined): boolean {
  return (
    outcome !== undefined &&
    (outcome.kind === "proposed" ||
      outcome.kind === "denied" ||
      outcome.kind === "declared-error" ||
      outcome.kind === "fault")
  );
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
  options: VerifyFootprintOptions = {},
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
  const earlyExit = isEarlyExitOutcome(options.outcome);
  const hasOverDeclared = overDeclaredReads.length > 0 || overDeclaredWrites.length > 0;
  const status = !sound
    ? "violation"
    : !hasOverDeclared
      ? "exact"
      : earlyExit
        ? "early-exit"
        : "over-declared";

  return Object.freeze({
    interactionId: contract.id,
    status,
    sound,
    earlyExit,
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

/** Trace/graph-level footprint report aggregated across multiple executions of one interaction. */
export type FootprintAccumulatorReport = Readonly<{
  interactionId: string;
  samples: number;
  earlyExitSamples: number;
  status: "exact" | "over-declared" | "violation";
  sound: boolean;
  undeclaredReads: readonly string[];
  undeclaredWrites: readonly string[];
  neverExercisedDeclaredReads: readonly string[];
  neverExercisedDeclaredChanges: readonly string[];
}>;

/** Aggregates per-invocation footprint observations across a graph or test suite. */
export interface FootprintAccumulator {
  record(input: JsonValue, actual: ObservedFootprintTouches, options?: VerifyFootprintOptions): FootprintVerificationReport;
  report(): FootprintAccumulatorReport;
}

export function createFootprintAccumulator(
  contract: Pick<InteractionContract, "id" | "reads" | "changes">,
): FootprintAccumulator {
  let samples = 0;
  let earlyExitSamples = 0;
  const undeclaredReads = new Set<string>();
  const undeclaredWrites = new Set<string>();
  const exercisedReads = new Set<string>();
  const exercisedChanges = new Set<string>();

  return {
    record(input, actual, options) {
      samples += 1;
      const result = verifyFootprint(contract, input, actual, options);
      if (result.earlyExit) earlyExitSamples += 1;
      for (const r of result.undeclaredReads) undeclaredReads.add(r);
      for (const w of result.undeclaredWrites) undeclaredWrites.add(w);
      for (const template of contract.reads) {
        const resolved = resolveFootprints([template], input);
        if (result.actualReads.some((a) => resolved.some((d) => footprintSubsumes(d, a)))) {
          exercisedReads.add(template);
        }
      }
      for (const template of contract.changes) {
        const resolved = resolveFootprints([template], input);
        if (result.actualWrites.some((a) => resolved.some((d) => footprintSubsumes(d, a)))) {
          exercisedChanges.add(template);
        }
      }
      return result;
    },
    report() {
      const sortedUndeclaredReads = uniqueSorted([...undeclaredReads]);
      const sortedUndeclaredWrites = uniqueSorted([...undeclaredWrites]);
      const neverReads = uniqueSorted(contract.reads.filter((t) => !exercisedReads.has(t)));
      const neverChanges = uniqueSorted(contract.changes.filter((t) => !exercisedChanges.has(t)));
      const sound = sortedUndeclaredReads.length === 0 && sortedUndeclaredWrites.length === 0;
      const status = !sound
        ? "violation"
        : neverReads.length > 0 || neverChanges.length > 0
          ? "over-declared"
          : "exact";
      return Object.freeze({
        interactionId: contract.id,
        samples,
        earlyExitSamples,
        status,
        sound,
        undeclaredReads: sortedUndeclaredReads,
        undeclaredWrites: sortedUndeclaredWrites,
        neverExercisedDeclaredReads: neverReads,
        neverExercisedDeclaredChanges: neverChanges,
      });
    },
  };
}

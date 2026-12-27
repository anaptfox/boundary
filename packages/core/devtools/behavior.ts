import type { SeamOutcome, SeamTap } from "@foxworth/boundary";
import {
  footprintSubsumes, jsonEquals, normalizeJson,
  type InvocationCertainty, type JsonValue, type ProjectionBindingManifest, type Sha256Digest,
} from "@foxworth/boundary/program";
import {
  analyzeBoundaryDebt, createRingBufferTap, createTelemetryAggregator, type BoundaryDebtReport,
} from "@foxworth/boundary/telemetry";

/** Each invocation must supply an isolated fixture, including its dependencies. */
export type OpenFixture<T> = (tap: SeamTap) => Promise<{
  subject: T;
  bindings: Record<string, { readonly manifest: ProjectionBindingManifest }>;
  dispose?: () => void | Promise<void>;
}>;

export type Behavior<T> = {
  id: string;
  readonly expected: JsonValue;
} & (
  | { run(subject: T): Promise<JsonValue> }
  | {
      /** Resolve input before mutating. Only run() evidence enters the report. */
      prepare(subject: T, matches?: (input: JsonValue) => boolean): Promise<{
        input: JsonValue;
        run(): Promise<JsonValue>;
      } | undefined>;
    }
);

export type DevToolsCall = {
  caller: string;
  interaction: string;
  realization: string;
  outcome: SeamOutcome["kind"];
  certainty: InvocationCertainty;
  changes: readonly string[];
  reads: readonly string[];
};

/** A read can follow a write across callers. Its result still needs a domain check. */
export type Readback = {
  after: { caller: string; interaction: string };
  read: { caller: string; interaction: string };
  shared: readonly string[];
  observed: boolean;
};

export type DevToolsTrace = {
  installation: string;
  installationDigest: Sha256Digest;
  /** Each caller can bind a different program from the same installation. */
  programs: Record<string, Sha256Digest>;
  projections: Record<string, Sha256Digest>;
  calls: DevToolsCall[];
  debt: BoundaryDebtReport;
  complete: boolean;
  readbacks: Readback[];
};

export type BehaviorResult = Readonly<{
  rule: string;
  verdict: "pass" | "fail" | "inconclusive";
  reason?: "input-mismatch";
  evidence: { expected: JsonValue; actual: JsonValue };
  trace: DevToolsTrace;
}>;

export type BehaviorComparison = Readonly<{
  verdict: "pass" | "regression" | "inconclusive";
  before: BehaviorResult;
  after: BehaviorResult;
}>;

function overlaps(left: string, right: string) {
  return footprintSubsumes(left, right) || footprintSubsumes(right, left);
}

// A successful read is evidence of a call sequence, never of the business result.
// Only suggest cross-caller checks on a single, sequential, local fixture.
function readbacks(calls: DevToolsCall[], readers: { caller: string; interaction: string; reads: readonly string[] }[]) {
  return calls.flatMap((write, index) => {
    if (write.outcome !== "returned") return [];
    return readers.flatMap(reader => {
      if (reader.caller === write.caller) return [];
      const shared = write.changes.filter(key => reader.reads.some(read => overlaps(key, read)));
      if (!shared.length) return [];
      const next = calls.slice(index + 1).find(call =>
        (call.certainty !== "not-started" && call.changes.some(key => shared.some(resource => overlaps(resource, key)))) ||
        (call.caller === reader.caller && call.interaction === reader.interaction && call.outcome === "returned"),
      );
      return [{
        after: { caller: write.caller, interaction: write.interaction },
        read: { caller: reader.caller, interaction: reader.interaction },
        shared,
        observed: next?.caller === reader.caller && next.interaction === reader.interaction,
      }];
    });
  });
}

/** Run the application's own flow. Return evidence, never the exercise's return value. */
export async function observe<T>(
  open: OpenFixture<T>, exercise: (subject: T) => Promise<unknown>, options: { capacity?: number } = {},
): Promise<DevToolsTrace> {
  const ring = createRingBufferTap(options);
  const fixture = await open(ring.tap);
  async function collect(): Promise<DevToolsTrace> {
    const bindings = Object.entries(fixture.bindings);
    const manifests = bindings.map(([, binding]) => binding.manifest);
    if (!bindings.length || new Set(manifests.map(m => m.installationDigest)).size !== 1 ||
        new Set(manifests.map(m => m.bindingDigest)).size !== manifests.length) {
      throw new Error("Use distinct bindings from one installation per fixture");
    }
    const readers = bindings.flatMap(([caller, { manifest }]) => manifest.interactions.flatMap(entry => {
      const descriptor = manifest.actualProgram.interactions.find(d => d.contract.id === entry.interactionId);
      if (!descriptor || entry.mode !== "direct" || descriptor.contract.changes.length) return [];
      return [{ caller, interaction: entry.interactionId, reads: descriptor.contract.reads }];
    }));
    await exercise(fixture.subject);
    const batch = ring.drain();
    const aggregator = createTelemetryAggregator();
    aggregator.ingestBatch(batch);
    const debt = analyzeBoundaryDebt(aggregator.snapshot());
    const calls: DevToolsCall[] = [];
    for (const fact of batch.facts) {
      if (fact.kind !== "invoked") continue;
      const header = fact.header;
      const source = bindings.find(([, b]) => b.manifest.bindingDigest === header.bindingDigest);
      if (!source) throw new Error("Unexpected binding in fixture telemetry");
      calls.push({
        caller: source[0], interaction: header.interactionId, realization: header.realizationId,
        outcome: fact.outcome.kind, certainty: fact.certainty, changes: header.changes, reads: header.reads,
      });
    }
    const complete = debt.completeness.complete && debt.completeness.observed === calls.length &&
      calls.length === batch.stats.observed && calls.length > 0;
    return {
      installation: manifests[0]!.installationId,
      installationDigest: manifests[0]!.installationDigest,
      programs: Object.fromEntries(bindings.map(([name, b]) => [name, b.manifest.actualProgramDigest])),
      projections: Object.fromEntries(bindings.map(([name, b]) => [name, b.manifest.projectionDigest])),
      calls, debt, complete,
      readbacks: complete ? readbacks(calls, readers) : [],
    };
  }
  let trace: DevToolsTrace;
  try {
    trace = await collect();
  } catch (error) {
    try { await fixture.dispose?.(); } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Fixture exercise and cleanup failed");
    }
    throw error;
  }
  await fixture.dispose?.();
  return trace;
}

/** Keep the prepared input local to one comparison, including simultaneous runs of the same rule. */
async function evaluate<T>(open: OpenFixture<T>, rule: Behavior<T>, reference?: JsonValue) {
  const expected = normalizeJson(rule.expected);
  let actual: JsonValue | undefined;
  let input: JsonValue | undefined;
  const matches = reference === undefined ? undefined : (value: JsonValue) => jsonEquals(reference, value);
  const trace = await observe(open, async subject => {
    if ("run" in rule) {
      actual = normalizeJson(await rule.run(subject));
      return;
    }
    const prepared = await rule.prepare(subject, matches);
    if (!prepared) return;
    input = normalizeJson(prepared.input);
    if (matches && !matches(input)) return;
    actual = normalizeJson(await prepared.run());
  });
  const verdict = actual === undefined || !trace.complete ? "inconclusive"
    : jsonEquals(expected, actual) ? "pass" : "fail";
  const result: BehaviorResult = {
    rule: rule.id, verdict, evidence: { expected, actual: actual ?? null }, trace,
    ...(actual === undefined ? { reason: "input-mismatch" } : {}),
  };
  return { result, input };
}

/** Evaluate one explicit application expectation on a fresh fixture. */
export async function check<T>(open: OpenFixture<T>, rule: Behavior<T>): Promise<BehaviorResult> {
  return (await evaluate(open, rule)).result;
}

/** Both sides answer to the same independent expectation. No automatic golden updates. */
export async function compare<T>(baseline: OpenFixture<T>, candidate: OpenFixture<T>, rule: Behavior<T>): Promise<BehaviorComparison> {
  const { result: before, input } = await evaluate(baseline, rule);
  const { result: after } = await evaluate(candidate, rule, input);
  const comparable = jsonEquals(before.trace.programs, after.trace.programs) &&
    jsonEquals(before.trace.projections, after.trace.projections) &&
    jsonEquals(before.evidence.expected, after.evidence.expected);
  const verdict = !comparable || before.verdict !== "pass" || after.verdict === "inconclusive"
    ? "inconclusive" : after.verdict === "pass" ? "pass" : "regression";
  return { verdict, before, after } as const;
}

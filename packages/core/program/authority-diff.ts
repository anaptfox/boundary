import type { InteractionMode, ProjectionInteraction, ProjectionManifest } from "./artifacts";
import { contractChanges, type ContractDelta } from "./delta";
import { footprintSubsumes } from "./footprint";
import { compareUtf8, type JsonSchema } from "./json";
import { interactionContractIdentity, type InteractionContract } from "./program";
import { acceptsEvery } from "./schema-compatibility";
import { jsonEquals } from "./snapshot";
import { isObject } from "./validation";

/** Exhaustive authority-evolution verdict ordered by severity lattice. */
export type AuthorityVerdict =
  | "unchanged" | "narrowed" | "breaking" | "indeterminate"
  | "widened" | "footprint-expanded" | "mode-escalated";

/** Every contract/projection dimension evaluated independently without short-circuiting. */
export type AuthorityDimension = "modes" | "input" | "output" | "error" | "reads" | "changes" | "traits";
export type AuthorityDimensions = Readonly<Record<AuthorityDimension, AuthorityVerdict>>;

/** Closed structural codes emitted when static monotonicity cannot be proved. */
export type IndeterminateReason =
  | "pattern-changed" | "not-schema-changed" | "combinator-changed"
  | "range-shifted" | "template-swapped";

export type ContractAuthorityDiff = Readonly<{
  interactionId: string;
  verdict: AuthorityVerdict;
  callerBreaking: boolean;
  dimensions: AuthorityDimensions;
  indeterminateReasons: readonly IndeterminateReason[];
  delta: ContractDelta;
}>;

export type ModeAuthorityDiff = Readonly<{ verdict: AuthorityVerdict; callerBreaking: boolean }>;

export type ProjectionInteractionAuthorityDiff = Readonly<{
  interactionId: string;
  verdict: AuthorityVerdict;
  callerBreaking: boolean;
  dimensions: AuthorityDimensions;
  indeterminateReasons: readonly IndeterminateReason[];
  beforeModes: readonly InteractionMode[];
  afterModes: readonly InteractionMode[];
  contractDiff?: ContractAuthorityDiff;
}>;

export type ProjectionAuthorityDiff = Readonly<{
  verdict: AuthorityVerdict;
  callerBreaking: boolean;
  dimensions: AuthorityDimensions;
  indeterminateReasons: readonly IndeterminateReason[];
  interactions: readonly ProjectionInteractionAuthorityDiff[];
}>;

type DimensionResult = Readonly<{ verdict: AuthorityVerdict; reasons: readonly IndeterminateReason[] }>;

const VERDICT_RANK: Readonly<Record<AuthorityVerdict, number>> = {
  unchanged: 0, narrowed: 1, breaking: 2, indeterminate: 3,
  widened: 4, "footprint-expanded": 5, "mode-escalated": 6,
};
const DIMENSIONS: readonly AuthorityDimension[] = [
  "modes", "input", "output", "error", "reads", "changes", "traits",
];

function maxVerdict(left: AuthorityVerdict, right: AuthorityVerdict): AuthorityVerdict {
  return VERDICT_RANK[right] > VERDICT_RANK[left] ? right : left;
}

function freezeReasons(reasons: Iterable<IndeterminateReason>): readonly IndeterminateReason[] {
  return Object.freeze([...new Set(reasons)].sort(compareUtf8) as IndeterminateReason[]);
}

type NumericBound = Readonly<{ value: number; exclusive: boolean }>;

function effectiveBound(
  inclusive: unknown,
  exclusive: unknown,
  tighter: (a: number, b: number) => boolean,
): NumericBound | undefined {
  const inc = typeof inclusive === "number" ? { value: inclusive, exclusive: false } : undefined;
  const exc = typeof exclusive === "number" ? { value: exclusive, exclusive: true } : undefined;
  if (!inc) return exc;
  if (!exc) return inc;
  return tighter(exc.value, inc.value) || exc.value === inc.value ? exc : inc;
}

function compareBound(
  before: NumericBound | undefined,
  after: NumericBound | undefined,
  fallback: number,
  tighter: (a: number, b: number) => boolean,
): -1 | 0 | 1 {
  const bVal = before ? before.value : fallback;
  const aVal = after ? after.value : fallback;
  if (aVal !== bVal) return tighter(aVal, bVal) ? 1 : -1;
  const bEx = before?.exclusive ?? false;
  const aEx = after?.exclusive ?? false;
  return aEx === bEx ? 0 : aEx ? 1 : -1;
}

function rangeShifted(bLow: number, aLow: number, bHigh: number, aHigh: number): boolean {
  return (aLow > bLow && aHigh > bHigh) || (aLow < bLow && aHigh < bHigh);
}

function isRangeShifted(before: JsonSchema, after: JsonSchema): boolean {
  const numLow = compareBound(
    effectiveBound(before.minimum, before.exclusiveMinimum, (a, b) => a > b),
    effectiveBound(after.minimum, after.exclusiveMinimum, (a, b) => a > b),
    -Infinity, (a, b) => a > b,
  );
  const numHigh = compareBound(
    effectiveBound(before.maximum, before.exclusiveMaximum, (a, b) => a < b),
    effectiveBound(after.maximum, after.exclusiveMaximum, (a, b) => a < b),
    Infinity, (a, b) => a < b,
  );
  if ((numLow > 0 && numHigh < 0) || (numLow < 0 && numHigh > 0)) return true;
  if (rangeShifted(
    typeof before.minLength === "number" ? before.minLength : 0,
    typeof after.minLength === "number" ? after.minLength : 0,
    typeof before.maxLength === "number" ? before.maxLength : Infinity,
    typeof after.maxLength === "number" ? after.maxLength : Infinity,
  )) return true;
  return rangeShifted(
    typeof before.minItems === "number" ? before.minItems : 0,
    typeof after.minItems === "number" ? after.minItems : 0,
    typeof before.maxItems === "number" ? before.maxItems : Infinity,
    typeof after.maxItems === "number" ? after.maxItems : Infinity,
  );
}

function combinatorChanged(before: JsonSchema, after: JsonSchema): boolean {
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const bVal = before[key];
    const aVal = after[key];
    if (bVal === undefined && aVal === undefined) continue;
    if (bVal === undefined || aVal === undefined || !jsonEquals(bVal, aVal)) return true;
  }
  return false;
}

function alignedChildSchemas(
  before: JsonSchema,
  after: JsonSchema,
  includePropertyNames = false,
): readonly (readonly [JsonSchema, JsonSchema])[] {
  const pairs: Array<readonly [JsonSchema, JsonSchema]> = [];
  if (isObject(before.properties) && isObject(after.properties)) {
    for (const [key, bProp] of Object.entries(before.properties)) {
      const aProp = Object.hasOwn(after.properties, key) ? after.properties[key] : undefined;
      if (isObject(bProp) && aProp !== undefined && isObject(aProp)) pairs.push([bProp, aProp]);
    }
  }
  if (isObject(before.additionalProperties) && isObject(after.additionalProperties)) {
    pairs.push([before.additionalProperties, after.additionalProperties]);
  }
  if (includePropertyNames && isObject(before.propertyNames) && isObject(after.propertyNames)) {
    pairs.push([before.propertyNames, after.propertyNames]);
  }
  if (isObject(before.items) && isObject(after.items)) {
    pairs.push([before.items, after.items]);
  }
  if (Array.isArray(before.prefixItems) && Array.isArray(after.prefixItems)) {
    const len = Math.min(before.prefixItems.length, after.prefixItems.length);
    for (let i = 0; i < len; i += 1) {
      const bItem = before.prefixItems[i];
      const aItem = after.prefixItems[i];
      if (bItem !== undefined && aItem !== undefined && isObject(bItem) && isObject(aItem)) {
        pairs.push([bItem, aItem]);
      }
    }
  }
  return pairs;
}

function collectSchemaIndeterminateReasons(
  before: JsonSchema,
  after: JsonSchema,
  out: Set<IndeterminateReason>,
): void {
  if (jsonEquals(before, after)) return;
  if (
    acceptsEvery(after, before, "$", "reject").compatible ||
    acceptsEvery(before, after, "$", "reject").compatible
  ) {
    return;
  }
  if (typeof before.pattern === "string" && typeof after.pattern === "string" && before.pattern !== after.pattern) {
    out.add("pattern-changed");
  }
  if ((isObject(before.not) || isObject(after.not)) && !jsonEquals(before.not ?? null, after.not ?? null)) {
    out.add("not-schema-changed");
  }
  if (isRangeShifted(before, after)) out.add("range-shifted");
  if (combinatorChanged(before, after)) out.add("combinator-changed");
  for (const [bChild, aChild] of alignedChildSchemas(before, after, true)) {
    collectSchemaIndeterminateReasons(bChild, aChild, out);
  }
}

function hasOutputDisclosureWidening(before: JsonSchema, after: JsonSchema): boolean {
  if (jsonEquals(before, after)) return false;
  if (acceptsEvery(before, after, "$", "reject").compatible) return false;
  if (acceptsEvery(after, before, "$", "reject").compatible) return true;
  if (before.additionalProperties === false) {
    if (after.additionalProperties !== false) return true;
    const beforeProps = isObject(before.properties) ? before.properties : {};
    if (isObject(after.properties)) {
      for (const key of Object.keys(after.properties)) {
        if (!Object.hasOwn(beforeProps, key)) return true;
      }
    }
  }
  return alignedChildSchemas(before, after).some(([bChild, aChild]) =>
    hasOutputDisclosureWidening(bChild, aChild),
  );
}

function hasStrictInputWidening(before: JsonSchema, after: JsonSchema): boolean {
  if (jsonEquals(before, after)) return false;
  if (before.additionalProperties === false && after.additionalProperties !== false) return true;
  if (Array.isArray(before.required)) {
    const afterReq = new Set(Array.isArray(after.required) ? after.required : []);
    for (const name of before.required) {
      if (typeof name === "string" && !afterReq.has(name)) {
        const stillAllowed =
          (isObject(after.properties) && Object.hasOwn(after.properties, name)) ||
          after.additionalProperties !== false;
        if (stillAllowed) return true;
      }
    }
  }
  for (const [bChild, aChild] of alignedChildSchemas(before, after)) {
    if (jsonEquals(bChild, aChild)) continue;
    const wider = acceptsEvery(aChild, bChild, "$", "reject").compatible;
    const narrower = acceptsEvery(bChild, aChild, "$", "reject").compatible;
    if ((wider && !narrower) || (!wider && !narrower && hasStrictInputWidening(bChild, aChild))) {
      return true;
    }
  }
  return false;
}

function classifyInputSchema(before: JsonSchema, after: JsonSchema): DimensionResult {
  if (jsonEquals(before, after)) return { verdict: "unchanged", reasons: [] };
  const afterAcceptsBefore = acceptsEvery(after, before, "inputSchema", "reject").compatible;
  const beforeAcceptsAfter = acceptsEvery(before, after, "inputSchema", "reject").compatible;
  if (afterAcceptsBefore && beforeAcceptsAfter) return { verdict: "unchanged", reasons: [] };
  if (afterAcceptsBefore) return { verdict: "widened", reasons: [] };
  if (beforeAcceptsAfter) return { verdict: "narrowed", reasons: [] };
  const reasons = new Set<IndeterminateReason>();
  collectSchemaIndeterminateReasons(before, after, reasons);
  if (reasons.size > 0) return { verdict: "indeterminate", reasons: freezeReasons(reasons) };
  if (hasStrictInputWidening(before, after)) return { verdict: "widened", reasons: [] };
  return { verdict: "breaking", reasons: [] };
}

function classifyCovariantSchema(before: JsonSchema, after: JsonSchema, path: string): DimensionResult {
  if (jsonEquals(before, after)) return { verdict: "unchanged", reasons: [] };
  const beforeAcceptsAfter = acceptsEvery(before, after, path, "reject").compatible;
  const afterAcceptsBefore = acceptsEvery(after, before, path, "reject").compatible;
  if (beforeAcceptsAfter && afterAcceptsBefore) return { verdict: "unchanged", reasons: [] };
  if (beforeAcceptsAfter) return { verdict: "narrowed", reasons: [] };
  if (afterAcceptsBefore) return { verdict: "widened", reasons: [] };
  const reasons = new Set<IndeterminateReason>();
  collectSchemaIndeterminateReasons(before, after, reasons);
  if (hasOutputDisclosureWidening(before, after)) {
    return { verdict: "widened", reasons: freezeReasons(reasons) };
  }
  if (reasons.size > 0) return { verdict: "indeterminate", reasons: freezeReasons(reasons) };
  return { verdict: "breaking", reasons: [] };
}

function classifyErrorSchema(
  before: JsonSchema | undefined,
  after: JsonSchema | undefined,
): DimensionResult {
  if (before === undefined && after === undefined) return { verdict: "unchanged", reasons: [] };
  if (before !== undefined && after === undefined) return { verdict: "narrowed", reasons: [] };
  if (before === undefined && after !== undefined) return { verdict: "widened", reasons: [] };
  return classifyCovariantSchema(before!, after!, "errorSchema");
}

function classifyFootprintDimension(
  before: readonly string[],
  after: readonly string[],
): DimensionResult {
  if (before.length === after.length && before.every((entry, idx) => entry === after[idx])) {
    return { verdict: "unchanged", reasons: [] };
  }
  const afterExcess = after.filter((entry) => !before.some((b) => footprintSubsumes(b, entry)));
  const beforeExcess = before.filter((entry) => !after.some((a) => footprintSubsumes(a, entry)));
  const reasons: IndeterminateReason[] = [];
  if (
    afterExcess.some((entry) => entry.includes("{")) &&
    beforeExcess.some((entry) => entry.includes("{"))
  ) {
    reasons.push("template-swapped");
  }
  if (afterExcess.length > 0) {
    return { verdict: "footprint-expanded", reasons: freezeReasons(reasons) };
  }
  if (beforeExcess.length > 0) return { verdict: "narrowed", reasons: [] };
  return { verdict: "unchanged", reasons: [] };
}

function classifyTraitsDimension(
  before: InteractionContract,
  after: InteractionContract,
): DimensionResult {
  if (before.idempotencyKey === after.idempotencyKey && before.compensates === after.compensates) {
    return { verdict: "unchanged", reasons: [] };
  }
  for (const field of ["idempotencyKey", "compensates"] as const) {
    if (before[field] !== undefined && after[field] !== before[field]) {
      return { verdict: "breaking", reasons: [] };
    }
  }
  return { verdict: "narrowed", reasons: [] };
}

/** Classify projection execution-mode evolution for one interaction. */
export function classifyModesDiff(
  beforeModes: readonly InteractionMode[],
  afterModes: readonly InteractionMode[],
): ModeAuthorityDiff {
  const before = new Set(beforeModes);
  const after = new Set(afterModes);
  const callerBreaking = [...before].some((mode) => !after.has(mode));
  if (before.size === 0 && after.size === 0) return Object.freeze({ verdict: "unchanged", callerBreaking: false });
  if (before.size === 0) return Object.freeze({ verdict: "widened", callerBreaking: false });
  if (after.size === 0) return Object.freeze({ verdict: "narrowed", callerBreaking: true });
  if (before.size === after.size && [...before].every((mode) => after.has(mode))) {
    return Object.freeze({ verdict: "unchanged", callerBreaking: false });
  }
  if (!before.has("direct") && after.has("direct")) {
    return Object.freeze({ verdict: "mode-escalated", callerBreaking });
  }
  if (before.has("direct") && !after.has("direct")) {
    return Object.freeze({ verdict: "narrowed", callerBreaking: true });
  }
  const addedAny = [...after].some((mode) => !before.has(mode));
  return Object.freeze({
    verdict: addedAny ? "widened" : "narrowed",
    callerBreaking,
  });
}

function foldDimensions(dimensions: AuthorityDimensions): AuthorityVerdict {
  let verdict: AuthorityVerdict = "unchanged";
  for (const dim of DIMENSIONS) verdict = maxVerdict(verdict, dimensions[dim]);
  return verdict;
}

/**
 * Exhaustive per-dimension static authority evolution report for one contract.
 * Evaluates every dimension independently, keeps `verdict` orthogonal to
 * `callerBreaking`, and emits no host approval policy flags.
 */
export function classifyContractDiff(
  before: InteractionContract,
  after: InteractionContract,
): ContractAuthorityDiff {
  const previous = interactionContractIdentity(before);
  const next = interactionContractIdentity(after);
  const delta = contractChanges(previous, next);

  const input = classifyInputSchema(previous.inputSchema, next.inputSchema);
  const output = classifyCovariantSchema(previous.outputSchema, next.outputSchema, "outputSchema");
  const error = classifyErrorSchema(previous.errorSchema, next.errorSchema);
  const reads = classifyFootprintDimension(previous.reads, next.reads);
  const changes = classifyFootprintDimension(previous.changes, next.changes);
  const traits = classifyTraitsDimension(previous, next);

  const dimensions: AuthorityDimensions = Object.freeze({
    modes: "unchanged",
    input: input.verdict,
    output: output.verdict,
    error: error.verdict,
    reads: reads.verdict,
    changes: changes.verdict,
    traits: traits.verdict,
  });
  const indeterminateReasons = freezeReasons([
    ...input.reasons,
    ...output.reasons,
    ...error.reasons,
    ...reads.reasons,
    ...changes.reasons,
    ...traits.reasons,
  ]);
  let verdict = foldDimensions(dimensions);
  if (previous.id !== next.id) verdict = maxVerdict(verdict, "breaking");

  return Object.freeze({
    interactionId: next.id,
    verdict,
    callerBreaking: !delta.existingCallers.compatible,
    dimensions,
    indeterminateReasons,
    delta,
  });
}

/**
 * Exhaustive authority evolution report across two ProjectionManifest surfaces.
 * Combines per-interaction mode evolution with contract evolution across all
 * seven dimensions without short-circuiting mixed edits.
 */
export function classifyProjectionDiff(
  before: ProjectionManifest,
  after: ProjectionManifest,
): ProjectionAuthorityDiff {
  const beforeSelections = new Map<string, ProjectionInteraction>(
    before.interactions.map((entry) => [entry.interactionId, entry]),
  );
  const afterSelections = new Map<string, ProjectionInteraction>(
    after.interactions.map((entry) => [entry.interactionId, entry]),
  );
  const beforeContracts = new Map<string, InteractionContract>(
    before.program.interactions.map((entry) => [entry.contract.id, entry.contract]),
  );
  const afterContracts = new Map<string, InteractionContract>(
    after.program.interactions.map((entry) => [entry.contract.id, entry.contract]),
  );

  const ids = [...new Set([...beforeSelections.keys(), ...afterSelections.keys()])].sort(compareUtf8);
  const entries: ProjectionInteractionAuthorityDiff[] = [];
  const aggregateDimensions: Record<AuthorityDimension, AuthorityVerdict> = {
    modes: "unchanged",
    input: "unchanged",
    output: "unchanged",
    error: "unchanged",
    reads: "unchanged",
    changes: "unchanged",
    traits: "unchanged",
  };
  const allReasons = new Set<IndeterminateReason>();
  let aggregateVerdict: AuthorityVerdict = "unchanged";
  let aggregateBreaking = false;

  for (const interactionId of ids) {
    const prevSel = beforeSelections.get(interactionId);
    const nextSel = afterSelections.get(interactionId);
    const beforeModes = Object.freeze([...(prevSel?.modes ?? [])]);
    const afterModes = Object.freeze([...(nextSel?.modes ?? [])]);
    const modeDiff = classifyModesDiff(beforeModes, afterModes);

    const prevContract = prevSel ? beforeContracts.get(interactionId) : undefined;
    const nextContract = nextSel ? afterContracts.get(interactionId) : undefined;
    const contractDiff =
      prevContract && nextContract ? classifyContractDiff(prevContract, nextContract) : undefined;

    const dimensions: AuthorityDimensions = Object.freeze({
      modes: modeDiff.verdict,
      input: contractDiff?.dimensions.input ?? "unchanged",
      output: contractDiff?.dimensions.output ?? "unchanged",
      error: contractDiff?.dimensions.error ?? "unchanged",
      reads: contractDiff?.dimensions.reads ?? "unchanged",
      changes: contractDiff?.dimensions.changes ?? "unchanged",
      traits: contractDiff?.dimensions.traits ?? "unchanged",
    });
    const reasons = contractDiff?.indeterminateReasons ?? Object.freeze([]);
    const aliasOrArityChanged =
      prevSel !== undefined &&
      nextSel !== undefined &&
      (prevSel.alias !== nextSel.alias || prevSel.inputArity !== nextSel.inputArity);
    let verdict = foldDimensions(dimensions);
    if (aliasOrArityChanged) verdict = maxVerdict(verdict, "breaking");
    const callerBreaking =
      modeDiff.callerBreaking || (contractDiff?.callerBreaking ?? false) || aliasOrArityChanged;

    entries.push(
      Object.freeze({
        interactionId,
        verdict,
        callerBreaking,
        dimensions,
        indeterminateReasons: reasons,
        beforeModes,
        afterModes,
        ...(contractDiff === undefined ? {} : { contractDiff }),
      }),
    );

    aggregateVerdict = maxVerdict(aggregateVerdict, verdict);
    aggregateBreaking = aggregateBreaking || callerBreaking;
    for (const dim of DIMENSIONS) {
      aggregateDimensions[dim] = maxVerdict(aggregateDimensions[dim], dimensions[dim]);
    }
    for (const reason of reasons) allReasons.add(reason);
  }

  return Object.freeze({
    verdict: aggregateVerdict,
    callerBreaking: aggregateBreaking,
    dimensions: Object.freeze(aggregateDimensions),
    indeterminateReasons: freezeReasons(allReasons),
    interactions: Object.freeze(entries),
  });
}

import {
  canonicalJson,
  jsonEquals,
  normalizeJson,
  validateInvocationObservation,
  type InstallationId,
  type InteractionMode,
  type InvocationCertainty,
  type InvocationObservation,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type ProjectionBindingInteraction,
  type ProjectionBindingManifest,
  type RawInvocationOutcome,
  type RealizationId,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import type { InteractionFaultCause } from "./errors";
import type { MaybePromise } from "./types";

/** Internal symbol hook allowing Handoff to emit SeamMiss facts without importing Host. */
export const SEAM_MISS_HOOK = Symbol.for("boundary.handoff.recordSeamMiss");

export type DeclaredEffectClass = "read-only" | "direct-mutation" | "controlled-request";

export type SchemaValidationRule =
  | "json" | "type" | "const" | "enum" | "anyOf" | "oneOf" | "allOf" | "not"
  | "minimum" | "maximum" | "exclusiveMinimum" | "exclusiveMaximum"
  | "minLength" | "maxLength" | "pattern" | "minItems" | "maxItems" | "items"
  | "uniqueItems" | "required" | "propertyNames" | "additionalProperties"
  | "payloadTooLarge" | "payloadTooDeep" | "payloadContainerTooWide"
  | "payloadStringTooLong" | "payloadTooManyNodes";

const HANDOFF_BOUNDS_RULES: Readonly<Record<string, SchemaValidationRule>> = Object.freeze({
  PAYLOAD_TOO_LARGE: "payloadTooLarge", PAYLOAD_TOO_DEEP: "payloadTooDeep",
  PAYLOAD_CONTAINER_TOO_WIDE: "payloadContainerTooWide", PAYLOAD_STRING_TOO_LONG: "payloadStringTooLong",
  PAYLOAD_TOO_MANY_NODES: "payloadTooManyNodes",
});

/** Map a Handoff structural bounds error code to its closed SchemaValidationRule token. */
export function handoffBoundsRule(code: string): SchemaValidationRule | undefined {
  return Object.hasOwn(HANDOFF_BOUNDS_RULES, code) ? HANDOFF_BOUNDS_RULES[code] : undefined;
}

export type SanitizedSchemaIssue = Readonly<{ schemaPath: string; rule: SchemaValidationRule }>;

export interface SeamIdentityHeader {
  readonly bindingDigest: Sha256Digest;
  readonly projectionDigest: Sha256Digest;
  readonly installationId: InstallationId;
  readonly installationDigest: Sha256Digest;
  readonly interactionId: string;
  readonly expectedContractDigest: Sha256Digest;
  readonly actualContractDigest: Sha256Digest;
  readonly mode: InteractionMode;
  readonly realizationId: RealizationId;
  readonly reads: readonly string[];
  readonly changes: readonly string[];
  readonly declaredEffectClass: DeclaredEffectClass;
  readonly callerName?: string;
  readonly trustTier?: string;
}

export type SeamOutcome =
  | Readonly<{ kind: "returned" }>
  | Readonly<{ kind: "proposed" }>
  | Readonly<{ kind: "declared-error"; code: string }>
  | Readonly<{ kind: "denied"; code: string; stage: number }>
  | Readonly<{ kind: "fault"; cause: InteractionFaultCause; invalidInput?: SanitizedSchemaIssue }>;

export type SeamMissReason = "unknown-interaction" | "disallowed-mode" | "stale-binding" | "revoked";

export type InvokedSeamFact = Readonly<{
  kind: "invoked";
  header: SeamIdentityHeader;
  certainty: InvocationCertainty;
  outcome: SeamOutcome;
  elapsedNs?: number;
  wireInputBytes?: number;
  wireOutputBytes?: number;
}>;

export type SeamMissFact = Readonly<{
  kind: "seam-miss";
  bindingDigest: Sha256Digest;
  projectionDigest: Sha256Digest;
  installationId: InstallationId;
  trustTier?: string;
  callerName?: string;
  reason: SeamMissReason;
  elapsedNs?: number;
}>;

export type SeamFact = InvokedSeamFact | SeamMissFact;

/** Synchronous, zero-payload telemetry tap. Never receives live host context. */
export type SeamTap = (fact: SeamFact) => void;
export type TapTiming = "off" | "total";
export type AuditFilter = "all" | "consequential" | ((fact: SeamFact) => boolean);

/** Host-owned awaited audit sink receiving both SeamFact and live typed context. */
export interface AuditSink<Context> {
  readonly when?: AuditFilter;
  record(fact: SeamFact, context: Context): MaybePromise<void>;
  onError?(error: unknown, fact: SeamFact): void;
}

export type SnapshottedAuditSink<Context> = Readonly<{
  when: AuditFilter;
  record: (fact: SeamFact, context: Context) => MaybePromise<void>;
  onError?: (error: unknown, fact: SeamFact) => void;
}>;

export const OUTCOME_RETURNED: SeamOutcome = Object.freeze({ kind: "returned" as const });
export const OUTCOME_PROPOSED: SeamOutcome = Object.freeze({ kind: "proposed" as const });
export const INVALID_JSON_ISSUE: SanitizedSchemaIssue = Object.freeze({ schemaPath: "$", rule: "json" as const });

const SEAM_MISS_REASONS = new Set<SeamMissReason>([
  "unknown-interaction", "disallowed-mode", "stale-binding", "revoked",
]);

export function isSeamMissReason(value: unknown): value is SeamMissReason {
  return typeof value === "string" && SEAM_MISS_REASONS.has(value as SeamMissReason);
}

/** Classify declared contract effect class from mode and declared `changes` footprint only. */
export function computeDeclaredEffectClass(
  mode: InteractionMode,
  changes: readonly string[],
): DeclaredEffectClass {
  if (mode === "request") return "controlled-request";
  return changes.length === 0 ? "read-only" : "direct-mutation";
}

/** Whether a SeamFact represents something beyond an ordinary successful declared read. */
export function isConsequentialSeamFact(fact: SeamFact): boolean {
  if (fact.kind === "seam-miss") return true;
  return fact.header.declaredEffectClass !== "read-only" || fact.outcome.kind !== "returned";
}

/** Convert an Invoked SeamFact to portable InvocationObservation v1, stripping non-portable fields. */
export function toInvocationObservation(
  fact: SeamFact,
  correlation?: JsonValue,
): InvocationObservation {
  if (fact === null || typeof fact !== "object") throw new TypeError("expected a SeamFact");
  if (fact.kind === "seam-miss") {
    throw new TypeError(`cannot convert a seam-miss SeamFact (${fact.reason}) to a portable InvocationObservation`);
  }
  if (fact.kind !== "invoked") throw new TypeError("expected an invoked SeamFact");
  const { header, certainty, outcome } = fact;
  return validateInvocationObservation({
    version: 1 as const,
    bindingDigest: header.bindingDigest,
    projectionDigest: header.projectionDigest,
    installationId: header.installationId,
    installationDigest: header.installationDigest,
    interactionId: header.interactionId,
    expectedContractDigest: header.expectedContractDigest,
    actualContractDigest: header.actualContractDigest,
    mode: header.mode,
    realizationId: header.realizationId,
    certainty,
    resultKind: outcome.kind,
    reads: header.reads,
    changes: header.changes,
    ...(correlation === undefined ? {} : { correlation: normalizeJson(correlation, "correlation") }),
  });
}

export function buildSeamIdentityHeader(
  manifest: ProjectionBindingManifest,
  entry: ProjectionBindingInteraction,
  reads: readonly string[],
  changes: readonly string[],
  callerName?: string,
  trustTier?: string,
): SeamIdentityHeader {
  const frozenReads = Object.freeze([...reads]);
  const frozenChanges = Object.freeze([...changes]);
  return Object.freeze({
    bindingDigest: manifest.bindingDigest,
    projectionDigest: manifest.projectionDigest,
    installationId: manifest.installationId,
    installationDigest: manifest.installationDigest,
    interactionId: entry.interactionId,
    expectedContractDigest: entry.expectedContractDigest,
    actualContractDigest: entry.actualContractDigest,
    mode: entry.mode,
    realizationId: entry.realizationId,
    reads: frozenReads,
    changes: frozenChanges,
    declaredEffectClass: computeDeclaredEffectClass(entry.mode, frozenChanges),
    ...(callerName === undefined ? {} : { callerName }),
    ...(trustTier === undefined ? {} : { trustTier }),
  });
}

export function snapshotSeamTap(tap: SeamTap | undefined): SeamTap | undefined {
  if (tap === undefined) return undefined;
  if (typeof tap !== "function") throw new TypeError("SeamTap must be a function");
  return tap;
}

export function validateTapTiming(tapTiming: TapTiming | undefined): TapTiming | undefined {
  if (tapTiming === undefined) return undefined;
  if (tapTiming !== "off" && tapTiming !== "total") throw new TypeError('tapTiming must be "off" or "total"');
  return tapTiming;
}

export function validateHostStamp(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

export function snapshotAuditSink<Context>(
  audit: AuditSink<Context> | undefined,
): SnapshottedAuditSink<Context> | undefined {
  if (audit === undefined) return undefined;
  if (audit === null || typeof audit !== "object") throw new TypeError("AuditSink must be an object");
  const { when = "all", record, onError } = audit;
  if (typeof record !== "function") throw new TypeError("AuditSink.record must be a function");
  if (when !== "all" && when !== "consequential" && typeof when !== "function") {
    throw new TypeError('AuditSink.when must be "all", "consequential", or a predicate function');
  }
  if (onError !== undefined && typeof onError !== "function") throw new TypeError("AuditSink.onError must be a function");
  return Object.freeze({
    when,
    record: record.bind(audit),
    ...(onError === undefined ? {} : { onError: onError.bind(audit) }),
  });
}

const hrtimeBigint: (() => bigint) | undefined = (
  globalThis as { process?: { hrtime?: { bigint?: () => bigint } } }
).process?.hrtime?.bigint;

export function startSeamClock(): bigint | number {
  return hrtimeBigint !== undefined ? hrtimeBigint() : performance.now();
}

export function stopSeamClock(start: bigint | number): number {
  if (typeof start === "bigint" && hrtimeBigint !== undefined) {
    const diff = hrtimeBigint() - start;
    return diff < 0n ? 0 : Number(diff);
  }
  const diff = (performance.now() - Number(start)) * 1_000_000;
  return diff < 0 ? 0 : Math.round(diff);
}

export function buildSeamMissFact(
  manifest: ProjectionBindingManifest,
  reason: SeamMissReason,
  trustTier?: string,
  callerName?: string,
  elapsedNs?: number,
): SeamMissFact {
  return Object.freeze({
    kind: "seam-miss" as const,
    bindingDigest: manifest.bindingDigest,
    projectionDigest: manifest.projectionDigest,
    installationId: manifest.installationId,
    ...(trustTier === undefined ? {} : { trustTier }),
    ...(callerName === undefined ? {} : { callerName }),
    reason,
    ...(elapsedNs === undefined ? {} : { elapsedNs }),
  });
}

export function buildInvokedSeamFact(
  header: SeamIdentityHeader,
  rawOutcome: RawInvocationOutcome,
  denialStage: number,
  invalidInput?: SanitizedSchemaIssue,
  elapsedNs?: number,
): InvokedSeamFact {
  const { result, certainty } = rawOutcome;
  let outcome: SeamOutcome;
  if (result.kind === "returned") outcome = OUTCOME_RETURNED;
  else if (result.kind === "proposed") outcome = OUTCOME_PROPOSED;
  else if (result.kind === "declared-error") outcome = Object.freeze({ kind: "declared-error" as const, code: result.code });
  else if (result.kind === "denied") outcome = Object.freeze({ kind: "denied" as const, code: result.code, stage: denialStage });
  else {
    const cause = result.cause as InteractionFaultCause;
    outcome = Object.freeze({
      kind: "fault" as const,
      cause,
      ...(cause === "invalid-input" && invalidInput !== undefined ? { invalidInput } : {}),
    });
  }
  return Object.freeze({
    kind: "invoked" as const,
    header,
    certainty,
    outcome,
    ...(elapsedNs === undefined ? {} : { elapsedNs }),
  });
}

/** Synchronous, fault-isolated delivery to a zero-context SeamTap (safe inside pure sync kernels). */
export function emitSeamTap(tap: SeamTap | undefined, fact: SeamFact): void {
  if (tap === undefined) return;
  try {
    tap(fact);
  } catch {
    // SeamTap errors are isolated so telemetry never alters invocation truth.
  }
}

/**
 * Sync-fast-path AuditSink dispatch: returns `void` synchronously when the sink
 * is skipped or synchronous, or a `Promise<void>` only when `audit.record` returns a thenable.
 */
export function dispatchAuditSink<Context>(
  audit: SnapshottedAuditSink<Context> | undefined,
  fact: SeamFact,
  context: Context,
): void | Promise<void> {
  if (audit === undefined) return;
  let shouldRecord = true;
  if (audit.when === "consequential") {
    shouldRecord = isConsequentialSeamFact(fact);
  } else if (typeof audit.when === "function") {
    try {
      shouldRecord = audit.when(fact) === true;
    } catch (error) {
      reportAuditError(audit, error, fact);
      return;
    }
  }
  if (!shouldRecord) return;
  try {
    const result = audit.record(fact, context);
    if (result !== null && result !== undefined && typeof (result as PromiseLike<void>).then === "function") {
      return Promise.resolve(result).catch((error) => {
        reportAuditError(audit, error, fact);
      });
    }
  } catch (error) {
    reportAuditError(audit, error, fact);
  }
}

export function emitSeamFact<Context>(
  tap: SeamTap | undefined,
  audit: SnapshottedAuditSink<Context> | undefined,
  fact: SeamFact,
  context: Context,
): void | Promise<void> {
  emitSeamTap(tap, fact);
  return dispatchAuditSink(audit, fact, context);
}

/** Non-throwing converter from an InvokedSeamFact to v1 InvocationObservation; returns undefined for SeamMiss. */
export function tryToInvocationObservation(
  fact: SeamFact,
  correlation?: JsonValue,
): InvocationObservation | undefined {
  return fact.kind === "invoked" ? toInvocationObservation(fact, correlation) : undefined;
}

function reportAuditError<Context>(
  audit: SnapshottedAuditSink<Context>,
  error: unknown,
  fact: SeamFact,
): void {
  if (audit.onError === undefined) return;
  try {
    audit.onError(error, fact);
  } catch {
    // Audit error hooks must not alter invocation truth either.
  }
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function declaredPropertyPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function matchesJsonType(type: string, value: JsonValue): boolean {
  if (type === "null") return value === null;
  if (type === "boolean") return typeof value === "boolean";
  if (type === "object") return isJsonObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "number") return typeof value === "number";
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "string") return typeof value === "string";
  return false;
}

const issue = (schemaPath: string, rule: SchemaValidationRule): SanitizedSchemaIssue =>
  Object.freeze({ schemaPath, rule });

/**
 * Project the first schema validation failure onto a zero-payload path:
 * declared property names come from the schema, unknown/record keys become `.<additional>`,
 * array indices collapse to `[*]`, and rules are closed enum tokens.
 */
export function projectSanitizedSchemaFailure(
  schema: JsonSchema,
  value: JsonValue,
  path = "$",
): SanitizedSchemaIssue | undefined {
  if (typeof schema.type === "string" && !matchesJsonType(schema.type, value)) return issue(path, "type");
  if (schema.const !== undefined && !jsonEquals(schema.const, value)) return issue(path, "const");
  if (Array.isArray(schema.enum) && !schema.enum.some((c) => jsonEquals(c, value))) return issue(path, "enum");
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((c) => isJsonObject(c) && projectSanitizedSchemaFailure(c, value, path) === undefined)) {
    return issue(path, "anyOf");
  }
  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const c of schema.oneOf) {
      if (isJsonObject(c) && projectSanitizedSchemaFailure(c, value, path) === undefined && ++matches === 2) break;
    }
    if (matches !== 1) return issue(path, "oneOf");
  }
  if (Array.isArray(schema.allOf)) {
    for (const c of schema.allOf) {
      if (!isJsonObject(c)) continue;
      const failed = projectSanitizedSchemaFailure(c, value, path);
      if (failed !== undefined) return failed;
    }
  }
  if (isJsonObject(schema.not) && projectSanitizedSchemaFailure(schema.not, value, path) === undefined) return issue(path, "not");
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return issue(path, "minimum");
    if (typeof schema.maximum === "number" && value > schema.maximum) return issue(path, "maximum");
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return issue(path, "exclusiveMinimum");
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return issue(path, "exclusiveMaximum");
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" || typeof schema.maxLength === "number") {
      let length = 0;
      for (const _ of value) length += 1;
      if (typeof schema.minLength === "number" && length < schema.minLength) return issue(path, "minLength");
      if (typeof schema.maxLength === "number" && length > schema.maxLength) return issue(path, "maxLength");
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) return issue(path, "pattern");
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return issue(path, "minItems");
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return issue(path, "maxItems");
    const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
    const itemPath = `${path}[*]`;
    for (let index = 0; index < value.length; index += 1) {
      const positional = prefix[index];
      if (isJsonObject(positional)) {
        const failed = projectSanitizedSchemaFailure(positional, value[index]!, itemPath);
        if (failed !== undefined) return failed;
      } else if (schema.items === false) return issue(itemPath, "items");
      else if (isJsonObject(schema.items)) {
        const failed = projectSanitizedSchemaFailure(schema.items, value[index]!, itemPath);
        if (failed !== undefined) return failed;
      }
    }
    if (schema.uniqueItems === true) {
      const seen = new Set<string>();
      for (const item of value) {
        const key = canonicalJson(item);
        if (seen.has(key)) return issue(itemPath, "uniqueItems");
        seen.add(key);
      }
    }
  }
  if (isJsonObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (typeof name === "string" && !Object.hasOwn(value, name)) return issue(declaredPropertyPath(path, name), "required");
      }
    }
    const properties = isJsonObject(schema.properties) ? schema.properties : undefined;
    const propertyNames = isJsonObject(schema.propertyNames) ? schema.propertyNames : undefined;
    const additionalSchema = isJsonObject(schema.additionalProperties) ? schema.additionalProperties : undefined;
    const additionalPath = `${path}.<additional>`;
    for (const [name, item] of Object.entries(value)) {
      if (propertyNames !== undefined && projectSanitizedSchemaFailure(propertyNames, name, additionalPath) !== undefined) {
        return issue(additionalPath, "propertyNames");
      }
      if (properties !== undefined && Object.hasOwn(properties, name)) {
        const propertySchema = properties[name];
        if (isJsonObject(propertySchema)) {
          const failed = projectSanitizedSchemaFailure(propertySchema, item, declaredPropertyPath(path, name));
          if (failed !== undefined) return failed;
        }
        continue;
      }
      if (schema.additionalProperties === false) return issue(additionalPath, "additionalProperties");
      if (additionalSchema !== undefined) {
        const failed = projectSanitizedSchemaFailure(additionalSchema, item, additionalPath);
        if (failed !== undefined) return failed;
      }
    }
  }
  return undefined;
}

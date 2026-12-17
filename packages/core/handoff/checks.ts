import type { InteractionMode, ProjectionBindingManifest, ProjectionBindingInteraction } from "@foxworth/boundary/program";
import { isInteractionId, isSha256Digest, validateSchemaValue, type JsonValue, type InteractionDescriptor, type SchemaValueIssue } from "@foxworth/boundary/program";
import { exactObject, snapshotJson } from "#program/internal";
import { DEFAULT_HANDOFF_LIMITS, guardUntrustedPayload, type HandoffLimits } from "./bounds";
import { HandoffError } from "./errors";
import type { HandoffFaultCause, HandoffInvocation, HandoffRequestMeta, HandoffValidationIssue } from "./types";

type ManifestIndex = Readonly<{
  interactions: ReadonlyMap<string, ReadonlyMap<InteractionMode, ProjectionBindingInteraction>>;
  expected: ReadonlyMap<string, InteractionDescriptor>;
  actual: ReadonlyMap<string, InteractionDescriptor>;
}>;

// Index only owned, validated snapshots. Raw caller manifests must still be
// snapshotted and checked before any derived lookup can be reused.
export const validatedManifests = new WeakMap<object, ManifestIndex>();

export const validatedInvocations = new WeakSet<object>();

export const BINDING_DOMAIN = "boundary.projection-binding/v1";

export const PROJECTION_DOMAIN = "boundary.projection/v1";

const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._~:/-]{0,255}$/u;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,256}$/;

export const ALIAS = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

export const FAULT_CAUSES = new Set<HandoffFaultCause>([
  "invalid-input",
  "revoked",
  "admission-failed",
  "request-failed",
  "idempotency-conflict",
  "idempotency-fenced",
  "precondition-failed",
  "invalid-realization-outcome",
  "realization-failed",
  "invalid-invocation",
]);

const invalidCode = {
  manifest: "INVALID_MANIFEST",
  invocation: "INVALID_INVOCATION",
  outcome: "INVALID_OUTCOME",
} as const;
type MessageKind = keyof typeof invalidCode;

export function exact(
  value: unknown,
  path: string,
  keys: readonly string[],
  optionalKeys: readonly string[] = [],
  kind: MessageKind = "manifest",
): Record<string, unknown> {
  return exactObject(value, {
    path,
    keys,
    optionalKeys,
    error: (failure) => new HandoffError(invalidCode[kind], failure.path, failure.message),
  });
}

export function snapshot(
  value: unknown,
  path: string,
  kind: MessageKind,
  limits: Partial<HandoffLimits> = DEFAULT_HANDOFF_LIMITS,
): JsonValue {
  guardUntrustedPayload(value, limits, {
    path,
    invalidCode: invalidCode[kind],
  });
  return snapshotJson(value, {
    path,
    error: (failure) => new HandoffError(invalidCode[kind], failure.path, failure.message),
  });
}

export function requireVersion(value: unknown, path: string): asserts value is 1 {
  if (value !== 1) {
    throw new HandoffError(
      "UNSUPPORTED_VERSION",
      path,
      "only Handoff protocol version 1 is accepted",
    );
  }
}

export function requireDigest(
  value: unknown,
  path: string,
  kind: MessageKind,
): asserts value is `sha256:${string}` {
  if (isSha256Digest(value)) return;
  throw new HandoffError(invalidCode[kind], path, "digest must be sha256:<64 lowercase hex>");
}

export function requireOpaqueId(
  value: unknown,
  path: string,
  kind: MessageKind,
): asserts value is string {
  if (typeof value === "string" && OPAQUE_ID.test(value)) return;
  throw new HandoffError(invalidCode[kind], path, "identity must be a stable non-empty ASCII token");
}

export function requireInteractionId(
  value: unknown,
  path: string,
  kind: MessageKind,
): asserts value is string {
  if (isInteractionId(value)) return;
  throw new HandoffError(invalidCode[kind], path, "interactionId is invalid");
}

export function requireMode(
  value: unknown,
  path: string,
  kind: MessageKind,
): asserts value is InteractionMode {
  if (value === "direct" || value === "request") return;
  throw new HandoffError(invalidCode[kind], path, 'mode must be "direct" or "request"');
}

export function validateHandoffRequestMeta(
  value: unknown,
  mode: InteractionMode,
): HandoffRequestMeta {
  if (mode !== "request") {
    throw new HandoffError(
      "INVALID_INVOCATION",
      "invocation.requestMeta",
      "requestMeta is valid only for request invocations",
    );
  }
  const meta = exact(
    value,
    "invocation.requestMeta",
    [],
    ["idempotencyKey", "preconditions"],
    "invocation",
  );
  if (Object.hasOwn(meta, "idempotencyKey")) {
    if (typeof meta.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(meta.idempotencyKey)) {
      throw new HandoffError(
        "INVALID_INVOCATION",
        "invocation.requestMeta.idempotencyKey",
        "idempotencyKey must be 1 to 256 printable non-whitespace ASCII characters",
      );
    }
  }
  if (Object.hasOwn(meta, "preconditions") && meta.preconditions === null) {
    throw new HandoffError(
      "INVALID_INVOCATION",
      "invocation.requestMeta.preconditions",
      "preconditions must not be null",
    );
  }
  return meta as HandoffRequestMeta;
}

export function descriptorById(
  interactions: readonly InteractionDescriptor[],
): ReadonlyMap<string, InteractionDescriptor> {
  return new Map(
    interactions.map((descriptor) => [descriptor.contract.id, descriptor]),
  );
}

export function interactionKey(interaction: ProjectionBindingInteraction): string {
  return `${interaction.interactionId}\u0000${interaction.mode}`;
}

export function pinnedInteraction(
  manifest: ProjectionBindingManifest,
  invocation: HandoffInvocation,
): ProjectionBindingInteraction {
  if (invocation.bindingDigest !== manifest.bindingDigest) {
    throw new HandoffError("STALE_BINDING", "invocation.bindingDigest", "invocation targets a different Binding");
  }
  if (invocation.installationId !== manifest.installationId) {
    throw new HandoffError("STALE_INSTALLATION", "invocation.installationId", "invocation targets a different Installation");
  }
  const index = validatedManifests.get(manifest)!;
  const byInteraction = index.interactions.get(invocation.interactionId);
  if (!byInteraction) {
    throw new HandoffError("INTERACTION_NOT_EXPOSED", "invocation.interactionId", "interaction is not exposed by this Binding");
  }
  const interaction = byInteraction.get(invocation.mode);
  if (!interaction) {
    throw new HandoffError("MODE_NOT_EXPOSED", "invocation.mode", "mode is not exposed by this Binding");
  }
  if (
    invocation.expectedContractDigest !== interaction.expectedContractDigest ||
    invocation.actualContractDigest !== interaction.actualContractDigest
  ) {
    throw new HandoffError("STALE_CONTRACT", "invocation.expectedContractDigest", "invocation contract pins do not match this Binding");
  }
  if (invocation.realizationId !== interaction.realizationId) {
    throw new HandoffError("STALE_REALIZATION", "invocation.realizationId", "invocation targets a different realization");
  }
  if (interaction.inputArity === 0 && invocation.input !== null) {
    const path = "invocation.input";
    const message = "zero-arity interactions require the canonical null wire input";
    throw new HandoffError("INVALID_INPUT", path, message, { issues: [{ path, message }] });
  }
  const expected = index.expected.get(invocation.interactionId)!;
  const actual = index.actual.get(invocation.interactionId)!;
  const issues = distinctIssues([
    ...validateSchemaValue(
      expected.contract.inputSchema,
      invocation.input,
      "invocation.input",
    ),
    ...validateSchemaValue(
      actual.contract.inputSchema,
      invocation.input,
      "invocation.input",
    ),
  ]);
  if (issues.length > 0) {
    throw new HandoffError(
      "INVALID_INPUT",
      issues[0]!.path,
      "input does not match both pinned contracts",
      { issues },
    );
  }
  return interaction;
}

function distinctIssues(
  issues: readonly SchemaValueIssue[],
): readonly HandoffValidationIssue[] {
  const seen = new Set<string>();
  const result: HandoffValidationIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.path}\u0000${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(Object.freeze({ path: issue.path, message: issue.message }));
  }
  return Object.freeze(result);
}

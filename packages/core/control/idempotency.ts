import { jsonEquals, type JsonValue } from "@foxworth/boundary/program";
import { controlError } from "./errors";
import type { ControlJournal, ControlTarget, ProposalRecord } from "./types";

export const CONTROL_KEY_MAX_BYTES = 256;

export type ControlIdempotencyScope = Readonly<{
  readonly requestedBy: string;
  readonly interactionId: string;
  readonly idempotencyKey: string;
}>;

const fallbackFences = new WeakMap<object, Set<string>>();

/** Validate 1..=256 printable non-whitespace ASCII characters (0x21..=0x7E). */
export function isPrintableNonWhitespaceAsciiKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > CONTROL_KEY_MAX_BYTES) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

export function validateIdempotencyKey(
  value: unknown,
  path = "control.request.idempotencyKey",
): string | undefined {
  if (value === undefined) return undefined;
  if (!isPrintableNonWhitespaceAsciiKey(value)) {
    throw controlError(
      "CONTROL_INVALID_IDEMPOTENCY_KEY",
      path,
      "idempotencyKey must be 1..=256 printable non-whitespace ASCII characters",
    );
  }
  return value;
}

export function extractContractIdempotencyKey(
  dottedPath: string,
  input: unknown,
  path = "control.request.idempotencyKey",
): string {
  let current: unknown = input;
  for (const segment of dottedPath.split(".")) {
    if (
      current === null ||
      typeof current !== "object" ||
      Array.isArray(current) ||
      !Object.hasOwn(current, segment)
    ) {
      throw controlError(
        "CONTROL_INVALID_IDEMPOTENCY_KEY",
        path,
        `contract idempotencyKey path ${dottedPath} is missing from input`,
      );
    }
    current = (current as Record<string, unknown>)[segment];
  }
  if (typeof current !== "string") {
    throw controlError(
      "CONTROL_INVALID_IDEMPOTENCY_KEY",
      path,
      `contract idempotencyKey path ${dottedPath} must resolve to a string`,
    );
  }
  return validateIdempotencyKey(current, path)!;
}

export function resolveRequestIdempotencyKey(args: {
  readonly explicitKey?: unknown;
  readonly contractPath?: string;
  readonly hostKey?: unknown;
  readonly input: unknown;
  readonly path?: string;
}): string | undefined {
  const path = args.path ?? "control.request.idempotencyKey";
  const explicit = validateIdempotencyKey(args.explicitKey, path);
  const contract =
    args.contractPath === undefined
      ? undefined
      : extractContractIdempotencyKey(args.contractPath, args.input, path);
  const host = validateIdempotencyKey(args.hostKey, path);
  const present = [explicit, contract, host].filter(
    (entry): entry is string => entry !== undefined,
  );
  if (present.length === 0) return undefined;
  const resolved = present[0]!;
  if (present.some((entry) => entry !== resolved)) {
    throw controlError(
      "CONTROL_INVALID_IDEMPOTENCY_KEY",
      path,
      "idempotencyKey sources disagree",
    );
  }
  return resolved;
}

export function serializeIdempotencyScope(scope: ControlIdempotencyScope): string {
  return JSON.stringify([scope.requestedBy, scope.interactionId, scope.idempotencyKey]);
}

function optionalJsonEquals(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  return jsonEquals(left, right);
}

/**
 * Exact replay check for `(requestedBy, interactionId, idempotencyKey)`.
 * Pinning installation/program/contract/realization/input/preconditions/revocationKey
 * detects incompatible reuses while allowing origin projection changes on the same installation.
 */
export function idempotencyReplayMatches(
  existing: ProposalRecord,
  candidate: {
    readonly requestedBy: string;
    readonly target: ControlTarget;
    readonly input: JsonValue;
    readonly preconditions?: JsonValue;
    readonly revocationKey?: string;
  },
): boolean {
  return (
    existing.requestedBy === candidate.requestedBy &&
    existing.interactionId === candidate.target.interactionId &&
    existing.installationId === candidate.target.installationId &&
    existing.installationDigest === candidate.target.installationDigest &&
    existing.programDigest === candidate.target.programDigest &&
    existing.expectedContractDigest === candidate.target.expectedContractDigest &&
    existing.contractDigest === candidate.target.contractDigest &&
    existing.executionRealizationId === candidate.target.executionRealizationId &&
    existing.controlRealizationDigest === candidate.target.controlRealizationDigest &&
    existing.controlDigest === candidate.target.controlDigest &&
    existing.revocationKey === candidate.revocationKey &&
    jsonEquals(existing.input, candidate.input) &&
    optionalJsonEquals(existing.preconditions, candidate.preconditions)
  );
}

function fenceSetFor(journal: object): Set<string> {
  let set = fallbackFences.get(journal);
  if (!set) {
    set = new Set<string>();
    fallbackFences.set(journal, set);
  }
  return set;
}

export async function isProposalIdempotencyFenced(
  journal: Pick<ControlJournal, "isNotAppliedFenced">,
  scope: ControlIdempotencyScope,
): Promise<boolean> {
  if (typeof journal.isNotAppliedFenced === "function") {
    return await journal.isNotAppliedFenced(scope);
  }
  return fenceSetFor(journal).has(serializeIdempotencyScope(scope));
}

export async function recordProposalNotAppliedFence(
  journal: Pick<ControlJournal, "recordNotAppliedFence">,
  scope: ControlIdempotencyScope,
): Promise<void> {
  if (typeof journal.recordNotAppliedFence === "function") {
    await journal.recordNotAppliedFence(scope);
    return;
  }
  fenceSetFor(journal).add(serializeIdempotencyScope(scope));
}

export async function lookupProposalByIdempotencyKey(
  journal: Pick<ControlJournal, "findProposalByIdempotencyKey"> &
    Partial<Pick<ControlJournal, "listProposals">>,
  scope: ControlIdempotencyScope,
): Promise<ProposalRecord | undefined> {
  if (typeof journal.findProposalByIdempotencyKey === "function") {
    return await journal.findProposalByIdempotencyKey(scope);
  }
  if (typeof journal.listProposals !== "function") return undefined;
  const proposals = await journal.listProposals();
  return proposals.find(
    (entry) =>
      entry.requestedBy === scope.requestedBy &&
      entry.interactionId === scope.interactionId &&
      entry.idempotencyKey === scope.idempotencyKey,
  );
}

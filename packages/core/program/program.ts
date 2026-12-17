import {
  ProgramError as RuntimeProgramError,
  type ProgramDiagnosticCode as BaseProgramDiagnosticCode,
} from "./program-error";
import { hashJson } from "./json-hash";
import {
  cloneJson,
  compareUtf8,
  isSha256Digest,
  normalizeJson,
  type DomainHasher,
  type JsonArray,
  type JsonObject,
  type JsonSchema,
  type Sha256Digest,
} from "./json";
import { exactObject } from "./snapshot";
import { validatePortableSchema } from "./validation";
import { validateFootprint, validateFootprintPlaceholders } from "./footprint";

export const INTERACTION_CONTRACT_DOMAIN = "boundary.interaction-contract/v1";
export const PROGRAM_DOMAIN = "boundary.program/v1";
export const INTERACTION_ID_PATTERN =
  "^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$" as const;
const INTERACTION_ID_REGEXP = new RegExp(INTERACTION_ID_PATTERN, "u");
const normalizedContracts = new WeakSet<object>();

export function isInteractionId(value: unknown): value is string {
  return typeof value === "string" && INTERACTION_ID_REGEXP.test(value);
}

/** The complete declared identity of one interaction in Boundary Program v1. */
export type InteractionContract = {
  readonly version: 1;
  readonly id: string;
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly errorSchema?: JsonSchema;
  readonly reads: readonly string[];
  readonly changes: readonly string[];
  readonly idempotencyKey?: string;
  readonly compensates?: string;
};

/** The exact contract value hashed for identity. */
export type InteractionContractIdentity = InteractionContract;

/** Exact interaction identity carried across realization and control seams. */
export type InteractionIdentity = {
  readonly interactionId: string;
  readonly contractDigest: Sha256Digest;
};

export type InteractionDocumentation = {
  readonly summary?: string;
  readonly description?: string;
};

export type InteractionDescriptorSource = {
  readonly contract: InteractionContract;
  readonly idempotencyKey?: string;
  readonly compensates?: string;
  readonly docs?: InteractionDocumentation;
  readonly annotations?: JsonObject;
};

/** Handler-free interaction meaning plus non-identity presentation metadata. */
export type InteractionDescriptor = {
  readonly version: 1;
  readonly contract: InteractionContract;
  readonly contractDigest: Sha256Digest;
  readonly docs: InteractionDocumentation;
  readonly annotations: JsonObject;
};

/** A deterministic handler-free set of interaction descriptors. */
export type Program = {
  readonly version: 1;
  readonly interactions: readonly InteractionDescriptor[];
  readonly programDigest: Sha256Digest;
};

export type ProgramDiff = {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly unchanged: readonly string[];
};

export type ProgramDiagnosticCode =
  | BaseProgramDiagnosticCode
  | "INVALID_FOOTPRINT_PLACEHOLDER_SCHEMA"
  | "UNRESOLVED_FOOTPRINT_PLACEHOLDER";

export interface ProgramError extends Omit<RuntimeProgramError, "code"> {
  readonly code: ProgramDiagnosticCode;
}

export type ProgramErrorConstructor = {
  new (code: ProgramDiagnosticCode, path: string, message: string): ProgramError;
  readonly prototype: ProgramError;
};

export const ProgramError: ProgramErrorConstructor =
  RuntimeProgramError as unknown as ProgramErrorConstructor;

function digest(
  hasher: DomainHasher,
  domain: string,
  value: JsonObject | JsonArray,
): Sha256Digest {
  const result = hasher(domain, value);
  if (!isSha256Digest(result)) {
    throw new ProgramError(
      "INVALID_HASHER_RESULT",
      domain,
      "hasher must return sha256:<64 lowercase hex>",
    );
  }
  return result;
}

function validateInteractionId(id: string): void {
  if (!isInteractionId(id)) {
    throw new ProgramError(
      "INVALID_INTERACTION_ID",
      `${id || "interaction"}.id`,
      `interaction id must be a stable ASCII token of at most 128 characters: ${id}`,
    );
  }
}

function normalizeEffects(
  interactionId: string,
  field: "reads" | "changes",
  rawValue: unknown,
): readonly string[] {
  const path = `${interactionId}.contract.${field}`;
  let value: ReturnType<typeof normalizeJson>;
  try {
    value = normalizeJson(rawValue, path);
  } catch {
    throw new ProgramError(
      "INVALID_INTERACTION_FOOTPRINT",
      path,
      `${field} must be an own enumerable data-property array of strings`,
    );
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ProgramError(
      "INVALID_INTERACTION_FOOTPRINT",
      path,
      `${field} must be an own enumerable data-property array of strings`,
    );
  }
  const values = value as readonly string[];
  const normalized = [...new Set(values.map((value) => validateFootprint(value, path)))].sort(compareUtf8);
  const empty = normalized.find((value) => !value.trim());
  if (empty !== undefined) {
    throw new ProgramError(
      field === "reads" ? "EMPTY_READ" : "EMPTY_CHANGE",
      `${interactionId}.contract.${field}`,
      `${interactionId} has an empty ${field === "reads" ? "read" : "change"}`,
    );
  }
  return Object.freeze(normalized);
}

function normalizeTrait(id: string, field: "idempotencyKey" | "compensates", value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || (field === "idempotencyKey"
    ? !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u.test(value)
    : !isInteractionId(value) || value === id)) {
    throw new ProgramError("INVALID_CONTRACT_TRAIT", `${id}.contract.${field}`, field === "compensates" && value === id
      ? "an interaction cannot compensate itself"
      : `invalid ${field}`);
  }
  return value;
}

function normalizeContract(contract: InteractionContract): InteractionContract {
  if (contract.version !== 1) {
    throw new ProgramError(
      "UNSUPPORTED_CONTRACT_VERSION",
      `${contract.id}.contract.version`,
      `${contract.id} must use interaction contract version 1`,
    );
  }
  const id = contract.id;
  validateInteractionId(id);
  const snapped = exactObject(contract as unknown, {
    path: `${id}.contract`,
    keys: ["version", "id", "inputSchema", "outputSchema", "reads", "changes"],
    optionalKeys: ["errorSchema", "idempotencyKey", "compensates"],
    error: (f) => new ProgramError("INVALID_INTERACTION_FOOTPRINT", f.path, f.message),
  });
  validatePortableSchema(snapped.inputSchema as JsonSchema, `${id}.inputSchema`);
  validatePortableSchema(snapped.outputSchema as JsonSchema, `${id}.outputSchema`);
  if (snapped.errorSchema !== undefined && snapped.errorSchema !== null) {
    validatePortableSchema(snapped.errorSchema as JsonSchema, `${id}.errorSchema`);
  }
  const inputSchema = cloneJson(snapped.inputSchema as JsonObject, `${id}.inputSchema`) as JsonSchema;
  const outputSchema = cloneJson(snapped.outputSchema as JsonObject, `${id}.outputSchema`) as JsonSchema;
  const reads = normalizeEffects(id, "reads", snapped.reads);
  const changes = normalizeEffects(id, "changes", snapped.changes);
  validateFootprintPlaceholders(reads, inputSchema, `${id}.contract.reads`);
  validateFootprintPlaceholders(changes, inputSchema, `${id}.contract.changes`);
  const normalized = Object.freeze({
    version: 1 as const,
    id,
    inputSchema,
    outputSchema,
    ...(snapped.errorSchema === undefined
      ? {}
      : {
          errorSchema: cloneJson(snapped.errorSchema as JsonObject, `${id}.errorSchema`) as JsonSchema,
        }),
    reads,
    changes,
    ...(normalizeTrait(id, "idempotencyKey", snapped.idempotencyKey) === undefined ? {} : { idempotencyKey: snapped.idempotencyKey as string }),
    ...(normalizeTrait(id, "compensates", snapped.compensates) === undefined ? {} : { compensates: snapped.compensates as string }),
  }) as InteractionContract;
  normalizedContracts.add(normalized);
  return normalized;
}

function normalizeDocumentation(
  docs: InteractionDocumentation,
): InteractionDocumentation {
  let normalized: JsonObject;
  try {
    const value = normalizeJson(docs, "descriptor.docs");
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new ProgramError(
        "INVALID_DOCUMENTATION",
        "descriptor.docs",
        "interaction documentation must be an object",
      );
    }
    normalized = value as JsonObject;
  } catch (error) {
    if (error instanceof ProgramError) throw error;
    throw new ProgramError(
      "INVALID_DOCUMENTATION",
      "descriptor.docs",
      "interaction documentation must be portable data",
    );
  }
  const unexpected = Object.keys(normalized).find(
    (key) => key !== "summary" && key !== "description",
  );
  if (unexpected !== undefined) {
    throw new ProgramError(
      "INVALID_DOCUMENTATION",
      `descriptor.docs.${unexpected}`,
      `unsupported documentation field: ${unexpected}`,
    );
  }
  for (const field of ["summary", "description"] as const) {
    if (normalized[field] !== undefined && typeof normalized[field] !== "string") {
      throw new ProgramError(
        "INVALID_DOCUMENTATION",
        `descriptor.docs.${field}`,
        `${field} must be a string`,
      );
    }
  }
  const summary = normalized.summary;
  const description = normalized.description;
  return Object.freeze({
    ...(summary === undefined ? {} : { summary: summary as string }),
    ...(description === undefined
      ? {}
      : { description: description as string }),
  });
}

/**
 * Return the exact JSON value hashed for contract identity. Docs, annotations,
 * execution policy and realization details are deliberately absent. Both
 * `reads` and `changes` participate because callers use the complete footprint
 * for authorization, invalidation, scheduling, and evidence.
 */
function identityFromNormalized(
  contract: InteractionContract,
): InteractionContractIdentity {
  return Object.freeze({
    version: 1,
    id: contract.id,
    inputSchema: contract.inputSchema,
    outputSchema: contract.outputSchema,
    ...(contract.errorSchema === undefined
      ? {}
      : { errorSchema: contract.errorSchema }),
    reads: contract.reads,
    changes: contract.changes,
    ...(contract.idempotencyKey === undefined ? {} : { idempotencyKey: contract.idempotencyKey }),
    ...(contract.compensates === undefined ? {} : { compensates: contract.compensates }),
  });
}

export function interactionContractIdentity(
  contract: InteractionContract,
): InteractionContractIdentity {
  const normalized = normalizedContracts.has(contract)
    ? contract
    : normalizeContract(contract);
  return identityFromNormalized(normalized);
}

export function digestInteractionContract(
  contract: InteractionContract,
  hasher: DomainHasher = hashJson,
): Sha256Digest {
  return digest(
    hasher,
    INTERACTION_CONTRACT_DOMAIN,
    interactionContractIdentity(contract) as unknown as JsonObject,
  );
}

export function createInteractionDescriptor(
  source: InteractionDescriptorSource,
  hasher: DomainHasher = hashJson,
): InteractionDescriptor {
  const normalizedSource = normalizeContract(source.contract);
  const contract = source.idempotencyKey === undefined && source.compensates === undefined
    ? normalizedSource
    : normalizeContract({
        ...normalizedSource,
        ...(source.idempotencyKey === undefined ? {} : { idempotencyKey: source.idempotencyKey }),
        ...(source.compensates === undefined ? {} : { compensates: source.compensates }),
      });
  const contractDigest = digestInteractionContract(contract, hasher);
  return Object.freeze({
    version: 1,
    contract,
    contractDigest,
    docs: normalizeDocumentation(source.docs ?? {}),
    annotations: cloneJson(
      source.annotations ?? {},
      `${contract.id}.annotations`,
    ),
  });
}

function normalizeDescriptor(
  descriptor: InteractionDescriptor,
  hasher: DomainHasher,
): InteractionDescriptor {
  if (descriptor.version !== 1) {
    throw new ProgramError(
      "UNSUPPORTED_DESCRIPTOR_VERSION",
      `${descriptor.contract.id}.descriptor.version`,
      `${descriptor.contract.id} must use interaction descriptor version 1`,
    );
  }
  const normalized = createInteractionDescriptor(
    {
      contract: descriptor.contract,
      docs: descriptor.docs,
      annotations: descriptor.annotations,
    },
    hasher,
  );
  if (normalized.contractDigest !== descriptor.contractDigest) {
    throw new ProgramError(
      "CONTRACT_DIGEST_MISMATCH",
      `${descriptor.contract.id}.contractDigest`,
      `${descriptor.contract.id} contract digest does not match its contract`,
    );
  }
  return normalized;
}

/** Return the exact sorted JSON array hashed for whole-program identity. */
export function programIdentity(
  interactions: readonly InteractionDescriptor[],
): JsonArray {
  return Object.freeze(
    [...interactions]
      .sort((left, right) =>
        compareUtf8(left.contract.id, right.contract.id),
      )
      .map((interaction) => interactionContractIdentity(interaction.contract)),
  );
}

export function digestProgram(
  interactions: readonly InteractionDescriptor[],
  hasher: DomainHasher = hashJson,
): Sha256Digest {
  return digest(hasher, PROGRAM_DOMAIN, programIdentity(interactions));
}

export function createProgram(
  interactions: readonly InteractionDescriptor[],
  hasher: DomainHasher = hashJson,
): Program {
  const normalized = interactions.map((interaction) => normalizeDescriptor(interaction, hasher));
  normalized.sort((left, right) =>
    compareUtf8(left.contract.id, right.contract.id),
  );
  for (let index = 1; index < normalized.length; index += 1) {
    const current = normalized[index]!;
    if (normalized[index - 1]!.contract.id === current.contract.id) {
      throw new ProgramError(
        "DUPLICATE_INTERACTION_ID",
        `program.interactions.${current.contract.id}`,
        `duplicate interaction id: ${current.contract.id}`,
      );
    }
  }

  const frozenInteractions = Object.freeze(normalized);
  return Object.freeze({
    version: 1,
    interactions: frozenInteractions,
    programDigest: digestProgram(frozenInteractions, hasher),
  });
}

export function validateProgram(
  program: Program,
  hasher: DomainHasher = hashJson,
): Program {
  if (program.version !== 1) {
    throw new ProgramError(
      "UNSUPPORTED_PROGRAM_VERSION",
      "program.version",
      "program must use version 1",
    );
  }
  const normalized = createProgram(program.interactions, hasher);
  if (normalized.programDigest !== program.programDigest) {
    throw new ProgramError(
      "PROGRAM_DIGEST_MISMATCH",
      "program.programDigest",
      "program digest does not match its interactions",
    );
  }
  return normalized;
}

export function composePrograms(
  programs: readonly Program[],
  hasher: DomainHasher = hashJson,
): Program {
  programs.forEach((program) => validateProgram(program, hasher));
  return createProgram(
    programs.flatMap((program) => [...program.interactions]),
    hasher,
  );
}

export function diffPrograms(previous: Program, next: Program): ProgramDiff {
  const before = new Map(
    previous.interactions.map((interaction) => [
      interaction.contract.id,
      interaction.contractDigest,
    ]),
  );
  const after = new Map(
    next.interactions.map((interaction) => [
      interaction.contract.id,
      interaction.contractDigest,
    ]),
  );
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort(compareUtf8);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];

  for (const id of ids) {
    if (!before.has(id)) added.push(id);
    else if (!after.has(id)) removed.push(id);
    else if (before.get(id) !== after.get(id)) changed.push(id);
    else unchanged.push(id);
  }

  return Object.freeze({
    added: Object.freeze(added),
    removed: Object.freeze(removed),
    changed: Object.freeze(changed),
    unchanged: Object.freeze(unchanged),
  });
}

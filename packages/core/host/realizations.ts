import { stampDiagnosticProvenance } from "@foxworth/boundary/program";
import type { ControlRequestContributions } from "./request-contributions";
import { metadataForControlRequestContributions } from "./request-contributions";
import type { AnyInteractionDefinition, InteractionDefinitions, RealizationId } from "./types";
import { HostError, rejectWithForeignInstanceCheck } from "./errors";

const directTag = Symbol("boundary.direct-realization");
const requestTag = Symbol("boundary.request-realization");
const directRealizations = new WeakSet<object>();
const requestRealizations = new WeakSet<object>();

export interface DirectRealization<Definition extends AnyInteractionDefinition = AnyInteractionDefinition, Context = void> {
  readonly kind: "direct";
  readonly realizationId: RealizationId;
  readonly handler: (...args: any[]) => unknown;
  readonly definition?: Definition;
  readonly [directTag]: true;
  readonly context?: Context;
}
export interface RequestRealization<Definition extends AnyInteractionDefinition = AnyInteractionDefinition, Context = void> {
  readonly kind: "request";
  readonly realizationId: RealizationId;
  readonly contribution: Readonly<{ interaction: object; controlDigest: string; previewSchema: object; request: (...args: any[]) => unknown }>;
  readonly [requestTag]: true;
  readonly definition?: Definition;
  readonly context?: Context;
}
export type RealizationEntry<Definition extends AnyInteractionDefinition, Context> = DirectRealization<Definition, Context> | RequestRealization<Definition, Context> | Readonly<{ direct?: DirectRealization<Definition, Context>; request?: RequestRealization<Definition, Context> }>;
export type RealizationMap<Definitions extends InteractionDefinitions, Context> = Readonly<Partial<{ [Alias in keyof Definitions]: RealizationEntry<Definitions[Alias], Context> }>>;
export type CoLocatedInstallOptions<Definitions extends InteractionDefinitions, Context> = Readonly<{ installationId: string; realizations: RealizationMap<Definitions, Context> }>;

function buildRequestRealization<Definition extends AnyInteractionDefinition, Context>(
  contribution: RequestRealization["contribution"],
  realizationId: RealizationId,
): RequestRealization<Definition, Context> {
  const entry = stampDiagnosticProvenance(
    { kind: "request" as const, contribution, realizationId, [requestTag]: true as const },
    "RequestRealization",
  ) as RequestRealization<Definition, Context>;
  Object.freeze(entry);
  requestRealizations.add(entry);
  return entry;
}

export function realizeDirect<Definition extends AnyInteractionDefinition = AnyInteractionDefinition, Context = void>(
  handler: (...args: any[]) => unknown,
  realizationId: RealizationId,
): DirectRealization<Definition, Context> {
  const entry = stampDiagnosticProvenance(
    { kind: "direct" as const, handler, realizationId, [directTag]: true as const },
    "DirectRealization",
  ) as DirectRealization<Definition, Context>;
  Object.freeze(entry);
  directRealizations.add(entry);
  return entry;
}

export function realizeRequest<Definition extends AnyInteractionDefinition = AnyInteractionDefinition, Context = void>(
  contribution: ControlRequestContributions<any, Context>,
  realizationId: RealizationId,
  alias?: string,
): RequestRealization<Definition, Context> {
  const metadata = metadataForControlRequestContributions<Context>(contribution);
  if (alias !== undefined) {
    const entry = metadata.entries.get(alias);
    if (!entry) {
      throw new HostError(
        "INVALID_REQUEST_BINDING",
        `realizeRequest.${alias}`,
        `request contributions do not contain alias "${alias}"`,
      );
    }
    return buildRequestRealization<Definition, Context>(entry, realizationId);
  }
  if (metadata.entries.size !== 1) {
    throw new HostError(
      "INVALID_REQUEST_BINDING",
      "realizeRequest",
      `request realization requires contributions for a single interaction or an explicit alias (received ${metadata.entries.size})`,
    );
  }
  return buildRequestRealization<Definition, Context>(
    metadata.entries.values().next().value!,
    realizationId,
  );
}

export function realizeRequests<
  Definitions extends InteractionDefinitions = InteractionDefinitions,
  Context = void,
  const Ids extends Partial<Record<keyof Definitions & string, RealizationId>> =
    Partial<Record<keyof Definitions & string, RealizationId>>,
>(
  contributions: ControlRequestContributions<Definitions, Context>,
  idMap: Ids,
): Readonly<{
  [Alias in keyof Ids & keyof Definitions & string]: RequestRealization<
    Definitions[Alias],
    Context
  >;
}> {
  const metadata = metadataForControlRequestContributions<Context>(contributions);
  const ids = inspectPlainDataRecord(idMap, "realizeRequests", "INVALID_REQUEST_BINDING");
  const expected = new Set(metadata.entries.keys());
  const provided = new Set(Object.keys(ids));
  const missing = [...expected].filter((key) => !provided.has(key));
  const extra = [...provided].filter((key) => !expected.has(key));
  if (missing.length > 0 || extra.length > 0) {
    throw new HostError(
      "REALIZATION_COVERAGE_MISMATCH",
      "realizeRequests",
      `request realization IDs mismatch (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
    );
  }
  const result: Record<string, RequestRealization<any, Context>> = {};
  for (const [alias, entry] of metadata.entries) {
    const realizationId = ids[alias];
    if (typeof realizationId !== "string" || realizationId.length === 0) {
      throw new HostError(
        "INVALID_REALIZATION_ID",
        `realizeRequests.${alias}`,
        "realizationId must be a non-empty stable ASCII token",
      );
    }
    Object.defineProperty(result, alias, {
      value: buildRequestRealization(entry, realizationId as RealizationId),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(result) as Readonly<{
    [Alias in keyof Ids & keyof Definitions & string]: RequestRealization<
      Definitions[Alias],
      Context
    >;
  }>;
}

export function isDirectRealization(value: unknown): value is DirectRealization {
  return value !== null && typeof value === "object" && directRealizations.has(value);
}

export function isRequestRealization(value: unknown): value is RequestRealization {
  return value !== null && typeof value === "object" && requestRealizations.has(value);
}

export function isRealizationPair(value: unknown): value is { direct?: unknown; request?: unknown } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (isDirectRealization(value) || isRequestRealization(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    const keys = Reflect.ownKeys(value);
    return keys.length > 0 && keys.every((key) => key === "direct" || key === "request");
  } catch {
    return false;
  }
}

export function inspectPlainDataRecord(
  value: unknown,
  path: string,
  code: "INVALID_INSTALLATION" | "INVALID_REQUEST_BINDING" = "INVALID_INSTALLATION",
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HostError(code, path, `${path} must be a plain record`);
  }
  let prototype: object | null;
  let keys: readonly (string | symbol)[];
  try {
    prototype = Object.getPrototypeOf(value) as object | null;
    keys = Reflect.ownKeys(value);
  } catch (cause) {
    throw new HostError(code, path, `${path} could not be inspected`, { cause });
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw new HostError(code, path, `${path} must use a plain-object prototype`);
  }
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== "string") {
      throw new HostError(code, `${path}.${String(key)}`, `${path} keys must be strings`);
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    } catch (cause) {
      throw new HostError(code, `${path}.${key}`, `${path} entry could not be inspected`, { cause });
    }
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      throw new HostError(code, `${path}.${key}`, `${path} entries must be enumerable data properties`);
    }
    Object.defineProperty(result, key, {
      value: descriptor.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

export function resolveRealizationEntry(
  raw: unknown,
  alias: string,
): Readonly<{ direct?: DirectRealization; request?: RequestRealization }> {
  if (isDirectRealization(raw)) return { direct: raw };
  if (isRequestRealization(raw)) return { request: raw };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HostError(
      "INVALID_INSTALLATION",
      `realizations.${alias}`,
      "realization entry must be created by realizeDirect, realizeRequest, or be a { direct?, request? } pair",
    );
  }
  // Check foreign provenance BEFORE plain-object key checks so a foreign
  // DirectRealization / RequestRealization gives DUPLICATE_BOUNDARY_INSTANCE.
  rejectIfForeignRealization(raw, `realizations.${alias}`, "DirectRealization | RequestRealization");
  const pair = inspectPlainDataRecord(raw, `realizations.${alias}`, "INVALID_INSTALLATION");
  for (const key of Object.keys(pair)) {
    if (key !== "direct" && key !== "request") {
      throw new HostError(
        "INVALID_INSTALLATION",
        `realizations.${alias}.${key}`,
        `unsupported realization entry field "${key}"; expected realizeDirect, realizeRequest, or { direct?, request? }`,
      );
    }
  }
  const rawDirect = pair.direct;
  const rawRequest = pair.request;
  if (rawDirect === undefined && rawRequest === undefined) {
    throw new HostError(
      "INVALID_INSTALLATION",
      `realizations.${alias}`,
      "realization entry must provide at least one of direct or request",
    );
  }
  if (rawDirect !== undefined && !isDirectRealization(rawDirect)) {
    rejectWithForeignInstanceCheck(
      "INVALID_INSTALLATION",
      `realizations.${alias}.direct`,
      "direct entry must be created by realizeDirect",
      rawDirect,
      "DirectRealization",
    );
  }
  if (rawRequest !== undefined && !isRequestRealization(rawRequest)) {
    rejectWithForeignInstanceCheck(
      "INVALID_INSTALLATION",
      `realizations.${alias}.request`,
      "request entry must be created by realizeRequest",
      rawRequest,
      "RequestRealization",
    );
  }
  return {
    ...(rawDirect !== undefined ? { direct: rawDirect } : {}),
    ...(rawRequest !== undefined ? { request: rawRequest } : {}),
  };
}

function rejectIfForeignRealization(
  value: unknown,
  path: string,
  expectedKind: string,
): void {
  // Only throws if `value` carries foreign provenance; returns normally otherwise.
  try {
    rejectWithForeignInstanceCheck("INVALID_INSTALLATION", path, "", value, expectedKind);
  } catch (error) {
    if (error instanceof HostError && error.code === "DUPLICATE_BOUNDARY_INSTANCE") {
      throw error;
    }
  }
}

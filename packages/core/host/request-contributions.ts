import {
  cloneJson,
  isSha256Digest,
  normalizeJson,
  stampDiagnosticProvenance,
  validatePortableSchema,
  type JsonSchema,
  type JsonValue,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import { exactObject } from "#program/internal";
import { metadataForCompiled, metadataForHandle } from "./compile";
import { HostError, InteractionFault, rejectWithForeignInstanceCheck } from "./errors";
import type {
  AnyInteractionDefinition,
  CompiledInteractions,
  DefinitionInput,
  MaybePromise,
  InteractionDefinitions,
  InteractionHandle,
  InteractionMode,
  RequestInvocationPolicy,
} from "./types";

export type RequestInvocationMeta = Readonly<{
  readonly idempotencyKey?: string;
  readonly preconditions?: JsonValue;
}>;

export type RequestCallOptions = Readonly<{
  readonly requestMeta?: RequestInvocationMeta;
}>;

const REQUEST_IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,256}$/;

/** @internal Validate and snapshot optional Host requestMeta before admission/dispatch. */
export function normalizeRequestInvocationMeta(
  value: unknown,
  mode: InteractionMode,
): RequestInvocationMeta | undefined {
  if (value === undefined) return undefined;
  if (mode !== "request") {
    throw new InteractionFault("invalid-invocation", "not-started", "requestMeta is valid only for request mode");
  }
  const meta = exactObject(value, {
    path: "invocation.requestMeta",
    keys: [],
    optionalKeys: ["idempotencyKey", "preconditions"],
    error: (failure) => new InteractionFault("invalid-invocation", "not-started", failure.message),
  });
  const idempotencyKey = meta.idempotencyKey;
  if (
    idempotencyKey !== undefined &&
    (typeof idempotencyKey !== "string" || !REQUEST_IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey))
  ) {
    throw new InteractionFault(
      "invalid-invocation",
      "not-started",
      "idempotencyKey must be 1 to 256 printable non-whitespace ASCII characters",
    );
  }
  let preconditions: JsonValue | undefined;
  if (Object.hasOwn(meta, "preconditions") && meta.preconditions !== undefined) {
    if (meta.preconditions === null) {
      throw new InteractionFault("invalid-invocation", "not-started", "preconditions must not be null");
    }
    try {
      preconditions = normalizeJson(meta.preconditions, "invocation.requestMeta.preconditions");
    } catch {
      throw new InteractionFault("invalid-invocation", "not-started", "preconditions must be portable JSON");
    }
  }
  return Object.freeze({
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    ...(preconditions === undefined ? {} : { preconditions }),
  });
}

declare const controlRequestContributionTypes: unique symbol;

/**
 * Opaque Host contribution artifact. Installation accepts only values minted
 * and snapshotted by this module, never caller-assembled structural records.
 */
export interface ControlRequestContributions<
  Definitions extends InteractionDefinitions = InteractionDefinitions,
  Context = unknown,
> {
  readonly [controlRequestContributionTypes]?: {
    readonly definitions: Definitions;
    readonly context: Context;
  };
}

export interface ControlRequestContributionSource<
  Definition extends AnyInteractionDefinition = AnyInteractionDefinition,
  Context = unknown,
  Proposal extends JsonValue = JsonValue,
> {
  readonly interaction: InteractionHandle<Definition>;
  readonly controlDigest: Sha256Digest;
  readonly previewSchema: JsonSchema;
  request(
    input: DefinitionInput<Definition>,
    context: Context,
    policy: RequestInvocationPolicy,
    requestMeta?: RequestInvocationMeta,
  ): MaybePromise<Proposal>;
}

export type ControlRequestContributionSources<
  Definitions extends InteractionDefinitions,
  Context,
> = Readonly<
  Partial<{
    [Alias in keyof Definitions]: ControlRequestContributionSource<
      Definitions[Alias],
      Context,
      any
    >;
  }>
>;

export type ControlRequestContributionMetadata<Context> = Readonly<{
  entries: ReadonlyMap<string, ControlRequestEntry<Context>>;
}>;

export type ControlRequestEntry<Context> = Readonly<{
  interaction: InteractionHandle;
  controlDigest: Sha256Digest;
  previewSchema: JsonSchema;
  request(
    input: JsonValue,
    context: Context,
    policy: RequestInvocationPolicy,
    requestMeta?: RequestInvocationMeta,
  ): MaybePromise<JsonValue>;
}>;

const contributionMetadata = new WeakMap<
  object,
  ControlRequestContributionMetadata<any>
>();

/**
 * @internal Support seam consumed by `@foxworth/boundary/control/host`.
 *
 * JavaScript package exports cannot authenticate which package called a
 * function. A direct caller of this support seam is therefore part of the Host
 * TCB; artifact authenticity means module-minted and mutation-safe, not that
 * arbitrary in-process request code has been proven effect-free.
 */
export function createControlRequestContributions<
  Definitions extends InteractionDefinitions,
  Context,
>(
  compiled: CompiledInteractions<Definitions>,
  sources: ControlRequestContributionSources<Definitions, Context>,
): ControlRequestContributions<Definitions, Context> {
  metadataForCompiled(compiled);
  if (sources === null || typeof sources !== "object" || Array.isArray(sources)) {
    throw new HostError(
      "INVALID_REQUEST_BINDING",
      "control.requests",
      "control request contributions must be a record",
    );
  }
  const entries = new Map<string, ControlRequestEntry<Context>>();
  for (const alias of Reflect.ownKeys(sources)) {
    if (typeof alias !== "string") {
      throw new HostError(
        "INVALID_REQUEST_BINDING",
        `control.requests.${String(alias)}`,
        "control request contribution aliases must be strings",
      );
    }
    const property = Object.getOwnPropertyDescriptor(sources, alias);
    if (!property || !("value" in property) || !property.enumerable) {
      throw new HostError(
        "INVALID_REQUEST_BINDING",
        `control.requests.${alias}`,
        "control request contributions must be enumerable data properties",
      );
    }
    const source = property.value as ControlRequestContributionSource;
    if (source === null || typeof source !== "object") {
      throw new HostError(
        "INVALID_REQUEST_BINDING",
        `control.requests.${alias}`,
        "control request contribution must be an object",
      );
    }
    const interaction = source.interaction;
    const handle = metadataForHandle(interaction);
    if (!handle) {
      rejectWithForeignInstanceCheck(
        "FOREIGN_HANDLE",
        `control.requests.${alias}.interaction`,
        "control request contribution requires this compilation's handle under the same alias",
        interaction,
        "InteractionHandle",
      );
    }
    if (handle.compiled !== compiled || handle.alias !== alias) {
      throw new HostError(
        "FOREIGN_HANDLE",
        `control.requests.${alias}.interaction`,
        "control request contribution requires this compilation's handle under the same alias",
      );
    }
    const controlDigest = source.controlDigest;
    if (!isSha256Digest(controlDigest)) {
      throw new HostError(
        "INVALID_REQUEST_BINDING",
        `control.requests.${alias}.controlDigest`,
        "control request contribution requires an exact control digest",
      );
    }
    const previewSchema = cloneJson(
      source.previewSchema,
      `control.requests.${alias}.previewSchema`,
    ) as JsonSchema;
    validatePortableSchema(
      previewSchema,
      `control.requests.${alias}.previewSchema`,
    );
    const request = source.request;
    if (typeof request !== "function") {
      throw new HostError(
        "INVALID_REQUEST_BINDING",
        `control.requests.${alias}.request`,
        "control request contribution must expose proposal creation",
      );
    }
    entries.set(alias, Object.freeze({
      interaction,
      controlDigest,
      previewSchema,
      request(
        input: JsonValue,
        context: Context,
        policy: RequestInvocationPolicy,
        requestMeta?: RequestInvocationMeta,
      ) {
        return requestMeta === undefined
          ? request.call(undefined, input as never, context, policy)
          : request.call(undefined, input as never, context, policy, requestMeta);
      },
    }));
  }
  const artifact = stampDiagnosticProvenance(
    {},
    "ControlRequestContributions",
  ) as ControlRequestContributions<Definitions, Context>;
  Object.freeze(artifact);
  contributionMetadata.set(artifact, Object.freeze({ entries }));
  return artifact;
}

/** @internal Host installation authenticity check. */
export function metadataForControlRequestContributions<Context>(
  value: unknown,
): ControlRequestContributionMetadata<Context> {
  const metadata = value !== null && typeof value === "object"
    ? contributionMetadata.get(value)
    : undefined;
  if (!metadata) {
    rejectWithForeignInstanceCheck(
      "INVALID_REQUEST_BINDING",
      "requests",
      "an authentic Host request contribution artifact is required",
      value,
      "ControlRequestContributions",
    );
  }
  return metadata as ControlRequestContributionMetadata<Context>;
}

export type { RequestInvocationPolicy } from "./types";

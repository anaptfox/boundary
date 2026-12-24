import {
  cloneJson,
  hashJson,
  validatePortableSchema,
  type JsonSchema,
  type JsonValue,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import { realizeRequest, type RequestRealization } from "./realizations";
import {
  createControlRequestContributions,
  type ControlRequestContributionSource,
} from "./request-contributions";
import type {
  AnyInteractionDefinition,
  CompiledInteractions,
  InteractionDefinitions,
  RealizationId,
} from "./types";

export const HOST_REQUEST_DOMAIN = "boundary.host-request/v1";

/**
 * A host's own way to record a request instead of carrying it out. Validated
 * input arrives first, then the caller's context. The returned value goes back
 * to the caller, so include an ID they can use to follow the request.
 */
export type HostRequest<
  Definition extends AnyInteractionDefinition = AnyInteractionDefinition,
  Context = unknown,
> = Omit<ControlRequestContributionSource<Definition, Context>, "interaction" | "controlDigest"> & Readonly<{
  interaction?: never;
  /** Leave this out unless a Control definition supplies it. Boundary derives one otherwise. */
  controlDigest?: Sha256Digest;
}>;

/** Install one host request, deriving its identity when no Control definition supplies it. */
export function realizeHostRequest<Context>(
  compiled: CompiledInteractions<InteractionDefinitions>,
  alias: string,
  source: HostRequest<any, Context>,
  realizationId: RealizationId,
  path: string,
): RequestRealization<AnyInteractionDefinition, Context> {
  if (source === null || typeof source !== "object") throw new TypeError(`${path} must be an object`);
  const { controlDigest, request } = source;
  if (typeof request !== "function") throw new TypeError(`${path}.request must be a function`);
  const previewSchema = cloneJson(source.previewSchema, `${path}.previewSchema`) as JsonSchema;
  validatePortableSchema(previewSchema, `${path}.previewSchema`);
  const interaction = compiled.handles[alias]!;
  const contribution = createControlRequestContributions<InteractionDefinitions, Context>(compiled, {
    [alias]: {
      interaction,
      previewSchema,
      request,
      controlDigest: controlDigest === undefined
        ? hostRequestDigest(interaction, realizationId, previewSchema)
        : controlDigest,
    },
  });
  return realizeRequest(contribution, realizationId);
}

function hostRequestDigest(
  interaction: Readonly<{ interactionId: string; contractDigest: string }>,
  realizationId: RealizationId,
  previewSchema: JsonSchema,
): Sha256Digest {
  return hashJson(HOST_REQUEST_DOMAIN, {
    interactionId: interaction.interactionId,
    contractDigest: interaction.contractDigest,
    realizationId,
    previewSchema: previewSchema as JsonValue,
  });
}

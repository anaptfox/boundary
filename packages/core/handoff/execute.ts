import type { InteractionMode, ProjectionBindingManifest, RawInvocationOutcome, RawInvocationResult } from "@foxworth/boundary/program";
import { type JsonValue } from "@foxworth/boundary/program";
import { resolveHandoffLimitsInput, type HandoffLimits, type HandoffLimitsInput } from "./bounds";
import { HandoffError, outcomeError } from "./errors";
import type { CheckedHandoff, HandoffExecutable, HandoffFaultCause, HandoffInvocation, HandoffOutcome, HandoffRequestMeta, HandoffResult } from "./types";
import { FAULT_CAUSES, exact, pinnedInteraction, snapshot, validatedManifests } from "./checks";
import { validateProjectionBindingManifest } from "./manifest";
import { validateHandoffInvocation, validateHandoffOutcome, validateHandoffOutcomeAgainstManifest } from "./messages";

const SEAM_MISS_HOOK = Symbol.for("boundary.handoff.recordSeamMiss");
type SeamMissReason = "unknown-interaction" | "disallowed-mode" | "stale-binding" | "revoked";
type SeamMissHook = (reason: SeamMissReason, context: unknown) => void | Promise<void>;

function seamMissReasonForError(error: HandoffError): SeamMissReason | undefined {
  switch (error.code) {
    case "STALE_BINDING":
    case "STALE_INSTALLATION":
    case "STALE_CONTRACT":
    case "STALE_REALIZATION":
      return "stale-binding";
    case "INTERACTION_NOT_EXPOSED":
      return "unknown-interaction";
    case "MODE_NOT_EXPOSED":
      return "disallowed-mode";
    default:
      return undefined;
  }
}

async function notifySeamMiss(
  binding: HandoffExecutable,
  reason: SeamMissReason,
  context: unknown,
): Promise<void> {
  const hook = (binding as unknown as Record<symbol, unknown>)[SEAM_MISS_HOOK];
  if (typeof hook !== "function") return;
  try {
    await (hook as SeamMissHook)(reason, context);
  } catch {
    // Seam-miss telemetry/audit must never alter the HandoffError thrown.
  }
}

function hasImmutableManifest(
  binding: HandoffExecutable,
  manifest: ProjectionBindingManifest,
): boolean {
  try {
    const property = Object.getOwnPropertyDescriptor(binding, "manifest");
    if (
      !property || !("value" in property) || property.value !== manifest ||
      property.writable || property.configurable
    ) {
      return false;
    }
    const seen = new WeakSet<object>();
    const pending: unknown[] = [manifest];
    while (pending.length > 0) {
      const value = pending.pop();
      if (
        value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      ) {
        continue;
      }
      if (typeof value !== "object") return false;
      if (seen.has(value)) continue;
      if (!Object.isFrozen(value)) return false;
      const prototype = Object.getPrototypeOf(value);
      if (
        prototype !== null && prototype !== Object.prototype &&
        prototype !== Array.prototype
      ) {
        return false;
      }
      seen.add(value);
      for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string") return false;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor)) return false;
        pending.push(descriptor.value);
      }
    }
    return true;
  } catch {
    return false;
  }
}

function invalidInputOutcome(
  manifest: ProjectionBindingManifest,
  invocation: HandoffInvocation,
  error: HandoffError,
): HandoffOutcome {
  const issues = error.issues ?? Object.freeze([
    Object.freeze({ path: error.path, message: "input is invalid" }),
  ]);
  return validateHandoffOutcome({
    version: 1,
    bindingDigest: manifest.bindingDigest,
    installationId: invocation.installationId,
    interactionId: invocation.interactionId,
    expectedContractDigest: invocation.expectedContractDigest,
    actualContractDigest: invocation.actualContractDigest,
    mode: invocation.mode,
    realizationId: invocation.realizationId,
    certainty: "not-started",
    result: { kind: "fault", cause: "invalid-input", issues },
  });
}

function faultOutcome(
  manifest: ProjectionBindingManifest,
  invocation: HandoffInvocation,
  certainty: HandoffOutcome["certainty"],
  cause: HandoffFaultCause,
): HandoffOutcome {
  return validateHandoffOutcome({
    version: 1,
    bindingDigest: manifest.bindingDigest,
    installationId: invocation.installationId,
    interactionId: invocation.interactionId,
    expectedContractDigest: invocation.expectedContractDigest,
    actualContractDigest: invocation.actualContractDigest,
    mode: invocation.mode,
    realizationId: invocation.realizationId,
    certainty,
    result: { kind: "fault", cause },
  });
}

function rawResult(result: RawInvocationResult): HandoffResult {
  if (result.kind !== "fault") return result;
  return Object.freeze({
    kind: "fault",
    cause: FAULT_CAUSES.has(result.cause as HandoffFaultCause)
      ? result.cause as HandoffFaultCause
      : "realization-failed",
  });
}

async function outcomeFromRaw(
  manifest: ProjectionBindingManifest,
  invocation: HandoffInvocation,
  rawValue: RawInvocationOutcome,
  limits?: HandoffLimits,
): Promise<HandoffOutcome> {
  const owned = snapshot(rawValue, "hostOutcome", "outcome", limits);
  const raw = exact(
    owned,
    "hostOutcome",
    [
      "bindingDigest",
      "projectionDigest",
      "installationId",
      "installationDigest",
      "interactionId",
      "expectedContractDigest",
      "actualContractDigest",
      "mode",
      "realizationId",
      "certainty",
      "result",
    ],
    [],
    "outcome",
  ) as unknown as RawInvocationOutcome;
  const pinsMatch =
    raw.bindingDigest === manifest.bindingDigest &&
    raw.projectionDigest === manifest.projectionDigest &&
    raw.installationId === invocation.installationId &&
    raw.installationDigest === manifest.installationDigest &&
    raw.interactionId === invocation.interactionId &&
    raw.expectedContractDigest === invocation.expectedContractDigest &&
    raw.actualContractDigest === invocation.actualContractDigest &&
    raw.mode === invocation.mode &&
    raw.realizationId === invocation.realizationId;
  if (!pinsMatch) {
    throw outcomeError("outcome", "host outcome does not echo the invocation identity pins");
  }
  const outcome = validateHandoffOutcome({
    version: 1,
    bindingDigest: manifest.bindingDigest,
    installationId: raw.installationId,
    interactionId: raw.interactionId,
    expectedContractDigest: raw.expectedContractDigest,
    actualContractDigest: raw.actualContractDigest,
    mode: raw.mode,
    realizationId: raw.realizationId,
    certainty: raw.certainty,
    result: rawResult(raw.result),
  }, limits);
  return validateHandoffOutcomeAgainstManifest(manifest, outcome, limits);
}

/** Execute exactly once: no retry, rebind, replay, or replacement following. */
export async function executeHandoff<Context>(
  binding: HandoffExecutable,
  invocationValue: unknown,
  context: Context,
  limits?: HandoffLimitsInput,
): Promise<HandoffOutcome> {
  const resolvedLimits = limits === undefined ? undefined : resolveHandoffLimitsInput(limits);
  const invocation = validateHandoffInvocation(invocationValue, resolvedLimits);
  const manifest = validateProjectionBindingManifest(binding.manifest, resolvedLimits);
  return executeWithManifest(binding, manifest, invocation, context, resolvedLimits);
}

async function executeWithManifest<Context>(
  binding: HandoffExecutable,
  manifest: ProjectionBindingManifest,
  invocation: HandoffInvocation,
  context: Context,
  limits?: HandoffLimits,
): Promise<HandoffOutcome> {
  try {
    pinnedInteraction(manifest, invocation);
  } catch (error) {
    if (error instanceof HandoffError && error.code === "INVALID_INPUT") {
      return invalidInputOutcome(manifest, invocation, error);
    }
    if (error instanceof HandoffError) {
      const missReason = seamMissReasonForError(error);
      if (missReason !== undefined) {
        await notifySeamMiss(binding, missReason, context);
      }
    }
    throw error;
  }
  const interaction = binding.resolve(invocation.interactionId);
  if (!interaction) {
    await notifySeamMiss(binding, "unknown-interaction", context);
    throw new HandoffError("INTERACTION_NOT_EXPOSED", "invocation.interactionId", "live Binding no longer resolves this interaction");
  }
  let raw: RawInvocationOutcome;
  try {
    raw = await binding.invoke(
      {
        interaction,
        mode: invocation.mode,
        input: invocation.input,
        ...(invocation.requestMeta === undefined ? {} : { requestMeta: invocation.requestMeta }),
      },
      context,
    );
  } catch {
    return faultOutcome(manifest, invocation, "unknown", "realization-failed");
  }
  try {
    return await outcomeFromRaw(manifest, invocation, raw, limits);
  } catch {
    return invocation.mode === "request"
      ? faultOutcome(manifest, invocation, "unknown", "realization-failed")
      : faultOutcome(
          manifest,
          invocation,
          "unknown",
          "invalid-realization-outcome",
        );
  }
}

/** Create an exact portable envelope for one validated Binding mode. */
export async function createHandoffInvocation(
  manifestValue: unknown,
  interactionId: string,
  mode: InteractionMode,
  input: JsonValue,
  limits?: Partial<HandoffLimits> | Readonly<{ limits?: Partial<HandoffLimits>; requestMeta?: HandoffRequestMeta }>,
  options?: Readonly<{ requestMeta?: HandoffRequestMeta }>,
): Promise<HandoffInvocation> {
  let resolvedLimits: Partial<HandoffLimits> | undefined;
  let requestMeta: HandoffRequestMeta | undefined = options?.requestMeta;
  if (
    options === undefined &&
    limits !== null &&
    typeof limits === "object" &&
    !Array.isArray(limits) &&
    (Object.hasOwn(limits, "requestMeta") || Object.hasOwn(limits, "limits"))
  ) {
    const parsed = exact(limits, "options", [], ["limits", "requestMeta"], "invocation");
    resolvedLimits = parsed.limits as Partial<HandoffLimits> | undefined;
    requestMeta = parsed.requestMeta as HandoffRequestMeta | undefined;
  } else {
    resolvedLimits = limits as Partial<HandoffLimits> | undefined;
  }
  const manifest = validateProjectionBindingManifest(manifestValue, resolvedLimits);
  const interaction = validatedManifests.get(manifest)!.interactions.get(interactionId)?.get(mode);
  if (!interaction) {
    throw new HandoffError("MODE_NOT_EXPOSED", "interaction", "Binding does not expose the requested interaction mode");
  }
  return validateHandoffInvocation({
    version: 1,
    bindingDigest: manifest.bindingDigest,
    installationId: manifest.installationId,
    interactionId: interaction.interactionId,
    expectedContractDigest: interaction.expectedContractDigest,
    actualContractDigest: interaction.actualContractDigest,
    mode: interaction.mode,
    realizationId: interaction.realizationId,
    input,
    ...(requestMeta === undefined ? {} : { requestMeta }),
  }, resolvedLimits);
}

/** Bind the checked seam while keeping context invocation-scoped. */
export async function createCheckedHandoff<Context>(
  binding: HandoffExecutable,
  limits?: HandoffLimitsInput,
): Promise<CheckedHandoff<Context>> {
  const resolvedLimits = limits === undefined ? undefined : resolveHandoffLimitsInput(limits);
  const source = binding.manifest;
  // Prove source stability before validation yields. Mutable or accessor-backed
  // seams still validate their current manifest on every invocation.
  const immutable = hasImmutableManifest(binding, source);
  const manifest = validateProjectionBindingManifest(source, resolvedLimits);
  return Object.freeze({
    manifest,
    async invoke(invocation: HandoffInvocation, context: Context) {
      return immutable
        ? executeWithManifest(
            binding,
            manifest,
            validateHandoffInvocation(invocation, resolvedLimits),
            context,
            resolvedLimits,
          )
        : executeHandoff(binding, invocation, context, resolvedLimits);
    },
  });
}

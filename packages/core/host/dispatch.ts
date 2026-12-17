import { checkedCoordinatedOutcome } from "./coordination";
import {
  observationCorrelation,
  publishObservation,
  type HostObservationContext,
} from "./observation";
import { bindingDescriptions, normalizeJson, validateSchemaValue, type JsonValue } from "@foxworth/boundary/program";
import { definitionForDeclaredError, isAuthenticDeclaredError } from "./definitions";
import { HostError, InteractionFault } from "./errors";
import { nativeDispatchOutcomeRecord } from "./native-outcome";
import type { InteractionMode, ProjectionBindingInteraction, RawInvocationOutcome, RequestInvocationPolicy, ResolvedBindingInteraction } from "./types";
import { admitted } from "./admission";
import { BindingMetadata, ModeResolution, bindingMetadata, bindingRevoked, resolvedMetadata } from "./binding-state";

function portableInput(
  value: unknown,
  resolution: ModeResolution<any>,
): JsonValue {
  let input: JsonValue;
  try {
    input = normalizeJson(value, `${resolution.actual.contract.id}.input`);
  } catch {
    throw new InteractionFault(
      "invalid-input",
      "not-started",
      "interaction input is not portable JSON",
    );
  }
  const actualIssues = validateSchemaValue(
    resolution.actual.contract.inputSchema,
    input,
    `${resolution.actual.contract.id}.input`,
  );
  const expectedIssues = resolution.sameContract
    ? actualIssues
    : validateSchemaValue(
        resolution.expected.contract.inputSchema,
        input,
        `${resolution.actual.contract.id}.input`,
      );
  if (expectedIssues.length > 0 || actualIssues.length > 0) {
    throw new InteractionFault(
      "invalid-input",
      "not-started",
      "interaction input does not match the bound contract",
    );
  }
  return input;
}

function outcomeBase(
  metadata: BindingMetadata<any>,
  manifest: ProjectionBindingInteraction,
) {
  return {
    bindingDigest: metadata.manifest.bindingDigest,
    projectionDigest: metadata.manifest.projectionDigest,
    installationId: metadata.installation.installationId,
    installationDigest: metadata.manifest.installationDigest,
    interactionId: manifest.interactionId,
    expectedContractDigest: manifest.expectedContractDigest,
    actualContractDigest: manifest.actualContractDigest,
    mode: manifest.mode,
    realizationId: manifest.realizationId,
  } as const;
}

function requestInvocationPolicy<Context>(
  metadata: BindingMetadata<Context>,
  resolution: ModeResolution<Context>,
): RequestInvocationPolicy {
  return Object.freeze({
    mode: "request",
    bindingDigest: metadata.manifest.bindingDigest,
    projectionDigest: metadata.manifest.projectionDigest,
    installationId: metadata.manifest.installationId,
    installationDigest: metadata.manifest.installationDigest,
    expectedProgramDigest: metadata.manifest.expectedProgramDigest,
    actualProgramDigest: metadata.manifest.actualProgramDigest,
    installationProgramDigest: metadata.installation.manifest.program.programDigest,
    interactionId: resolution.manifest.interactionId,
    expectedContractDigest: resolution.manifest.expectedContractDigest,
    actualContractDigest: resolution.manifest.actualContractDigest,
    realizationId: resolution.manifest.realizationId,
  });
}

function notStartedFault(
  metadata: BindingMetadata<any>,
  manifest: ProjectionBindingInteraction,
  cause: string,
): RawInvocationOutcome {
  return Object.freeze({
    ...outcomeBase(metadata, manifest),
    certainty: "not-started",
    result: Object.freeze({ kind: "fault", cause }),
  });
}

function modeResolution<Context>(
  metadata: BindingMetadata<Context>,
  binding: object,
  interaction: ResolvedBindingInteraction,
  mode: InteractionMode,
): ModeResolution<Context> | undefined {
  const resolved = resolvedMetadata.get(interaction);
  if (!resolved || resolved.binding !== binding) return undefined;
  return metadata.interactions.get(resolved.interactionId)?.byMode.get(mode);
}

export async function rawInvoke<Context>(
  binding: object,
  interaction: ResolvedBindingInteraction,
  mode: InteractionMode,
  input: unknown,
  context: Context,
): Promise<RawInvocationOutcome> {
  const metadata = bindingMetadata.get(binding) as BindingMetadata<Context> | undefined;
  if (metadata?.observer === undefined) {
    return rawInvokeUnobserved(binding, interaction, mode, input, context);
  }
  const correlation = observationCorrelation(metadata.observer, context);
  let validatedInput: JsonValue | undefined;
  let hostDetail: HostObservationContext | undefined;
  const outcome = await rawInvokeUnobserved(
    binding,
    interaction,
    mode,
    input,
    context,
    (normalized) => {
      validatedInput = normalized;
    },
    (detail) => {
      hostDetail = detail;
    },
  );
  const descriptor = metadata?.interactions.get(outcome.interactionId)?.byMode.get(mode)?.actual.contract;
  await publishObservation(
    metadata.observer, outcome,
    descriptor?.reads ?? [], descriptor?.changes ?? [], correlation, validatedInput, hostDetail,
  );
  return outcome;
}

function admissionDenialCode(code: unknown): string {
  return typeof code === "string" && code.trim().length > 0
    ? code
    : "CALL_NOT_ADMITTED";
}

async function rawInvokeUnobserved<Context>(
  binding: object,
  interaction: ResolvedBindingInteraction,
  mode: InteractionMode,
  rawInput: unknown,
  context: Context,
  onValidatedInput?: (input: JsonValue) => void,
  onHostDetail?: (detail: HostObservationContext) => void,
): Promise<RawInvocationOutcome> {
  const metadata = bindingMetadata.get(binding) as
    | BindingMetadata<Context>
    | undefined;
  if (!metadata) {
    throw new HostError(
      "INVALID_INVOCATION",
      "binding",
      "an authentic ProjectionBinding is required",
    );
  }
  const resolution = modeResolution(metadata, binding, interaction, mode);
  if (!resolution) {
    throw new InteractionFault(
      "invalid-invocation",
      "not-started",
      "resolved interaction or mode does not belong to this Binding",
    );
  }
  if (bindingRevoked(metadata)) {
    return notStartedFault(
      metadata,
      resolution.manifest,
      "revoked",
    );
  }
  let input: JsonValue;
  try {
    input = portableInput(rawInput, resolution);
    onValidatedInput?.(input);
  } catch (error) {
    return notStartedFault(
      metadata,
      resolution.manifest,
      error instanceof InteractionFault ? error.cause : "invalid-input",
    );
  }
  let admissionError: unknown;
  const decision = await admitted(
    metadata,
    resolution,
    input,
    context,
    onHostDetail === undefined
      ? undefined
      : (error) => {
          admissionError = error;
        },
  );
  if (!decision) {
    if (admissionError !== undefined) {
      onHostDetail?.({ faultDiagnostic: admissionError });
    }
    return notStartedFault(
      metadata,
      resolution.manifest,
      "admission-failed",
    );
  }
  if (decision.decision === "deny") {
    const code = admissionDenialCode(decision.code);
    if (typeof decision.reason === "string") {
      onHostDetail?.({ denialReason: decision.reason });
    }
    return Object.freeze({
      ...outcomeBase(metadata, resolution.manifest),
      certainty: "not-started",
      result: Object.freeze({ kind: "denied", code }),
    });
  }
  const authorizedContext = "context" in decision ? decision.context as Context : context;
  if (bindingRevoked(metadata)) {
    return notStartedFault(
      metadata,
      resolution.manifest,
      "revoked",
    );
  }

  if (metadata.coordinator !== undefined) {
    const request = Object.freeze({
      policy: Object.freeze(outcomeBase(metadata, resolution.manifest)),
      interaction: bindingDescriptions(metadata.manifest).find(entry =>
        entry.interactionId === resolution.manifest.interactionId && entry.mode === mode)!,
      input, context: authorizedContext,
    });
    let closed = false;
    let execution: Promise<RawInvocationOutcome> | undefined;
    let dispatchedOutcome: RawInvocationOutcome | undefined;
    let dispatchedDetail: HostObservationContext | undefined;
    const proceed = () => {
      if (closed) return Promise.reject(new TypeError("coordination continuation has expired"));
      // Assign before entering native code: a synchronous dispatcher can re-enter proceed.
      execution ??= Promise.resolve().then(async () => {
        if (bindingRevoked(metadata)) {
          dispatchedOutcome = notStartedFault(metadata, resolution.manifest, "revoked");
          dispatchedDetail = undefined;
          return dispatchedOutcome;
        }
        dispatchedOutcome = await dispatchInvocation(
          metadata,
          resolution,
          mode,
          input,
          authorizedContext,
          onHostDetail === undefined
            ? undefined
            : (detail) => {
                dispatchedDetail = detail;
              },
        );
        return dispatchedOutcome;
      });
      return execution;
    };
    try {
      const returned = metadata.coordinator(request, proceed);
      // A synchronous retained return must expire before queued microtasks can enter proceed.
      if (!(returned !== null && typeof returned === "object" && "then" in returned)) closed = true;
      const coordinated = await returned;
      closed = true;
      if (execution === undefined && bindingRevoked(metadata)) {
        return notStartedFault(metadata, resolution.manifest, "revoked");
      }
      const passedThrough = dispatchedOutcome !== undefined && coordinated === dispatchedOutcome;
      const checked = checkedCoordinatedOutcome(coordinated, request);
      if (passedThrough && dispatchedDetail !== undefined) {
        onHostDetail?.(dispatchedDetail);
      }
      return checked;
    } catch (error) {
      closed = true;
      if (error !== undefined) onHostDetail?.({ faultDiagnostic: error });
      return Object.freeze({ ...request.policy, certainty: "unknown", result: Object.freeze({ kind: "fault", cause: "realization-failed" }) });
    }
  }
  return dispatchInvocation(metadata, resolution, mode, input, authorizedContext, onHostDetail);
}

async function dispatchInvocation<Context>(
  metadata: BindingMetadata<Context>, resolution: ModeResolution<Context>,
  mode: InteractionMode, input: JsonValue, context: Context,
  onHostDetail?: (detail: HostObservationContext) => void,
): Promise<RawInvocationOutcome> {
  if (mode === "request") {
    try {
      const proposal = normalizeJson(
        await resolution.actual.request!.execute(
          input,
          context,
          requestInvocationPolicy(metadata, resolution),
        ),
        `${resolution.actual.contract.id}.proposal`,
      );
      if (
        validateSchemaValue(
          resolution.actual.request!.previewSchema,
          proposal,
          `${resolution.actual.contract.id}.proposal`,
        ).length > 0
      ) {
        return notStartedFault(
          metadata,
          resolution.manifest,
          "request-failed",
        );
      }
      return Object.freeze({
        ...outcomeBase(metadata, resolution.manifest),
        certainty: "not-started",
        result: Object.freeze({ kind: "proposed", proposal }),
      });
    } catch (error) {
      if (error !== undefined) onHostDetail?.({ faultDiagnostic: error });
      return notStartedFault(
        metadata,
        resolution.manifest,
        "request-failed",
      );
    }
  }

  try {
    const raw = await resolution.actual.direct!.execute(input, context);
    const native = nativeDispatchOutcomeRecord(raw);
    if (native?.kind === "denied") {
      if (native.reason !== undefined) {
        onHostDetail?.({ denialReason: native.reason });
      }
      return Object.freeze({
        ...outcomeBase(metadata, resolution.manifest),
        certainty: "not-started",
        result: Object.freeze({ kind: "denied", code: native.code }),
      });
    }
    if (native?.kind === "fault") {
      if (native.diagnostic !== undefined) {
        onHostDetail?.({ faultDiagnostic: native.diagnostic });
      }
      return Object.freeze({
        ...outcomeBase(metadata, resolution.manifest),
        certainty: native.certainty,
        result: Object.freeze({ kind: "fault", cause: "realization-failed" }),
      });
    }
    if (native?.kind === "declared-error") {
      const actualSchema = resolution.actual.errorSchemas[native.code];
      if (
        actualSchema !== undefined &&
        validateSchemaValue(
          actualSchema,
          native.details,
          `${resolution.actual.contract.id}.errors.${native.code}`,
        ).length === 0
      ) {
        return Object.freeze({
          ...outcomeBase(metadata, resolution.manifest),
          certainty: "completed",
          result: Object.freeze({
            kind: "declared-error",
            code: native.code,
            details: native.details,
          }),
        });
      }
      return Object.freeze({
        ...outcomeBase(metadata, resolution.manifest),
        certainty: "unknown",
        result: Object.freeze({
          kind: "fault",
          cause: "invalid-realization-outcome",
        }),
      });
    }
    const outputValue = native?.kind === "returned" ? native.value : raw;
    let output: JsonValue;
    try {
      output = normalizeJson(outputValue, `${resolution.actual.contract.id}.output`);
    } catch {
      return Object.freeze({
        ...outcomeBase(metadata, resolution.manifest),
        certainty: "unknown",
        result: Object.freeze({
          kind: "fault",
          cause: "invalid-realization-outcome",
        }),
      });
    }
    const actualIssues = validateSchemaValue(
      resolution.actual.contract.outputSchema,
      output,
      `${resolution.actual.contract.id}.output`,
    );
    const expectedIssues = resolution.sameContract
      ? actualIssues
      : validateSchemaValue(
          resolution.expected.contract.outputSchema,
          output,
          `${resolution.actual.contract.id}.output`,
        );
    if (actualIssues.length > 0 || expectedIssues.length > 0) {
      return Object.freeze({
        ...outcomeBase(metadata, resolution.manifest),
        certainty: "unknown",
        result: Object.freeze({
          kind: "fault",
          cause: "invalid-realization-outcome",
        }),
      });
    }
    return Object.freeze({
      ...outcomeBase(metadata, resolution.manifest),
      certainty: "completed",
      result: Object.freeze({ kind: "returned", value: output }),
    });
  } catch (error) {
    if (isAuthenticDeclaredError(error)) {
      const definition = definitionForDeclaredError(error);
      const actualSchema = resolution.actual.errorSchemas[error.code];
      if (
        definition === resolution.actual.definition &&
        actualSchema !== undefined &&
        error.interactionId === resolution.manifest.interactionId &&
        validateSchemaValue(
          actualSchema,
          error.details,
          `${error.interactionId}.errors.${error.code}`,
        ).length === 0
      ) {
        return Object.freeze({
          ...outcomeBase(metadata, resolution.manifest),
          certainty: "completed",
          result: Object.freeze({
            kind: "declared-error",
            code: error.code,
            details: error.details,
          }),
        });
      }
      return Object.freeze({
        ...outcomeBase(metadata, resolution.manifest),
        certainty: "unknown",
        result: Object.freeze({
          kind: "fault",
          cause: "invalid-realization-outcome",
        }),
      });
    }
    if (error !== undefined) onHostDetail?.({ faultDiagnostic: error });
    return Object.freeze({
      ...outcomeBase(metadata, resolution.manifest),
      certainty: "unknown",
      result: Object.freeze({ kind: "fault", cause: "realization-failed" }),
    });
  }
}

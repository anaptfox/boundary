import { checkedCoordinatedOutcome } from "./coordination";
import { copyHostFaultDiagnostic, getHostFaultDiagnostic, recordHostFaultDiagnostic } from "./fault-diagnostics";
import { observationCorrelation, publishObservation, type HostObservationContext } from "./observation";
import {
  INVALID_JSON_ISSUE,
  buildInvokedSeamFact,
  buildSeamMissFact,
  emitSeamFact,
  projectSanitizedSchemaFailure,
  startSeamClock,
  stopSeamClock,
  type SanitizedSchemaIssue,
  type SeamMissReason,
} from "./seam-tap";
import { bindingDescriptions, normalizeJson, validateSchemaValue, type JsonValue } from "@foxworth/boundary/program";
import { definitionForDeclaredError, isAuthenticDeclaredError } from "./definitions";
import { InteractionFault, type InteractionFaultCause } from "./errors";
import { nativeDispatchOutcomeRecord } from "./native-outcome";
import { normalizeRequestInvocationMeta, type RequestInvocationMeta } from "./request-contributions";
import type {
  AdmissionDecision,
  InteractionMode,
  ProjectionBindingInteraction,
  RawInvocationOutcome,
  RawInvocationResult,
  RequestInvocationPolicy,
  ResolvedBindingInteraction,
} from "./types";
import { BindingMetadata, ModeResolution, invocationRevoked, metadataForBinding, resolvedMetadata } from "./binding-state";

type InvokeHooks<Context> = Readonly<{
  onResolution?: (resolution: ModeResolution<Context>) => void;
  onMiss?: (reason: SeamMissReason) => void;
  onValidatedInput?: (input: JsonValue) => void;
  onInvalidInput?: (issue: SanitizedSchemaIssue) => void;
  onDenialStage?: (stage: number) => void;
  onHostDetail?: (detail: HostObservationContext) => void;
}>;

function portableInput(
  value: unknown,
  resolution: ModeResolution<any>,
  onInvalidInput?: (issue: SanitizedSchemaIssue) => void,
): JsonValue {
  let input: JsonValue;
  try {
    input = normalizeJson(value, `${resolution.actual.contract.id}.input`);
  } catch {
    onInvalidInput?.(INVALID_JSON_ISSUE);
    throw new InteractionFault("invalid-input", "not-started", "interaction input is not portable JSON");
  }
  const actualIssues = validateSchemaValue(resolution.actual.contract.inputSchema, input, `${resolution.actual.contract.id}.input`);
  const expectedIssues = resolution.sameContract
    ? actualIssues
    : validateSchemaValue(resolution.expected.contract.inputSchema, input, `${resolution.actual.contract.id}.input`);
  if (expectedIssues.length > 0 || actualIssues.length > 0) {
    if (onInvalidInput !== undefined) {
      const sanitized =
        (actualIssues.length > 0 ? projectSanitizedSchemaFailure(resolution.actual.contract.inputSchema, input) : undefined) ??
        (!resolution.sameContract && expectedIssues.length > 0
          ? projectSanitizedSchemaFailure(resolution.expected.contract.inputSchema, input)
          : undefined);
      if (sanitized !== undefined) onInvalidInput(sanitized);
    }
    throw new InteractionFault("invalid-input", "not-started", "interaction input does not match the bound contract");
  }
  return input;
}

function outcomeBase(metadata: BindingMetadata<any>, manifest: ProjectionBindingInteraction) {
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

function makeOutcome(
  metadata: BindingMetadata<any>,
  manifest: ProjectionBindingInteraction,
  certainty: RawInvocationOutcome["certainty"],
  result: RawInvocationResult,
): RawInvocationOutcome {
  return Object.freeze({ ...outcomeBase(metadata, manifest), certainty, result: Object.freeze(result) });
}

function faultOutcome(
  metadata: BindingMetadata<any>,
  manifest: ProjectionBindingInteraction,
  certainty: RawInvocationOutcome["certainty"],
  cause: string,
  error?: unknown,
): RawInvocationOutcome {
  const outcome = makeOutcome(metadata, manifest, certainty, { kind: "fault", cause });
  recordHostFaultDiagnostic(outcome, Object.freeze({
    interactionId: manifest.interactionId,
    mode: manifest.mode,
    cause: cause as InteractionFaultCause,
    certainty: certainty === "completed" ? "unknown" : certainty,
    error,
  }));
  return outcome;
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

function resolveMode<Context>(
  metadata: BindingMetadata<Context>,
  binding: object,
  interaction: ResolvedBindingInteraction,
  mode: InteractionMode,
): Readonly<{ resolution?: ModeResolution<Context>; miss?: SeamMissReason }> {
  const resolved = resolvedMetadata.get(interaction);
  if (!resolved || resolved.binding !== binding) return { miss: "unknown-interaction" };
  const entry = metadata.interactions.get(resolved.interactionId);
  if (!entry) return { miss: "unknown-interaction" };
  const resolution = entry.byMode.get(mode);
  return resolution ? { resolution } : { miss: "disallowed-mode" };
}

async function admitStage<Context>(
  metadata: BindingMetadata<Context>,
  resolution: ModeResolution<Context>,
  input: JsonValue,
  context: Context,
  onError?: (error: unknown) => void,
): Promise<AdmissionDecision | undefined> {
  try {
    const decision = await metadata.admission(Object.freeze({
      context,
      handle: Object.freeze({
        interactionId: resolution.manifest.interactionId,
        expectedContractDigest: resolution.manifest.expectedContractDigest,
        actualContractDigest: resolution.manifest.actualContractDigest,
        reads: resolution.expected.contract.reads,
        changes: resolution.expected.contract.changes,
      }),
      mode: resolution.manifest.mode,
      input,
      policy: Object.freeze({
        installationId: metadata.installation.installationId,
        realizationId: resolution.manifest.realizationId,
      }),
    }));
    if (decision === null || typeof decision !== "object" || (decision.decision !== "allow" && decision.decision !== "deny")) {
      return undefined;
    }
    return decision;
  } catch (error) {
    onError?.(error);
    return undefined;
  }
}

async function runAdmission<Context>(
  metadata: BindingMetadata<Context>,
  resolution: ModeResolution<Context>,
  input: JsonValue,
  context: Context,
  onError?: (error: unknown) => void,
): Promise<Readonly<{ decision: AdmissionDecision | undefined; stage: number; stageCount: number; revoked?: true }>> {
  const lineage: BindingMetadata<Context>[] = [];
  for (let current: BindingMetadata<Context> | undefined = metadata; current !== undefined; current = current.parent) {
    lineage.push(current);
  }
  lineage.reverse();
  let authorizedContext: unknown = context;
  for (let stage = 0; stage < lineage.length; stage += 1) {
    // Inter-stage check: abort before later restriction stages if revoked while awaiting an earlier stage.
    if (stage > 0 && invocationRevoked(metadata, authorizedContext as Context)) {
      return { decision: { decision: "allow" }, stage, stageCount: lineage.length, revoked: true };
    }
    const stageMeta = lineage[stage]!;
    const stageResolution = stageMeta.interactions.get(resolution.manifest.interactionId)?.byMode.get(resolution.manifest.mode);
    if (stageResolution === undefined) return { decision: undefined, stage, stageCount: lineage.length };
    const decision = await admitStage(stageMeta, stageResolution, input, context, onError);
    if (decision?.decision !== "allow") return { decision, stage, stageCount: lineage.length };
    if ("context" in decision) authorizedContext = decision.context;
  }
  return {
    decision: Object.is(authorizedContext, context)
      ? { decision: "allow" }
      : ({ decision: "allow", context: authorizedContext } as AdmissionDecision),
    stage: lineage.length,
    stageCount: lineage.length,
  };
}

export async function emitBindingSeamMiss<Context>(
  metadata: BindingMetadata<Context>,
  reason: SeamMissReason,
  context: Context,
): Promise<void> {
  if (metadata.tap === undefined && metadata.audit === undefined) return;
  const fact = buildSeamMissFact(
    metadata.manifest,
    reason,
    metadata.trustTier,
    metadata.callerName,
    metadata.tapTiming === "total" ? 0 : undefined,
  );
  await emitSeamFact(metadata.tap, metadata.audit, fact, context);
}

export async function rawInvoke<Context>(
  binding: object,
  interaction: ResolvedBindingInteraction,
  mode: InteractionMode,
  input: unknown,
  context: Context,
  requestMeta?: RequestInvocationMeta,
): Promise<RawInvocationOutcome> {
  const metadata = metadataForBinding<Context>(binding, "INVALID_INVOCATION", "binding", "an authentic ProjectionBinding is required");
  const hasSeam = metadata.tap !== undefined || metadata.audit !== undefined;
  if (!hasSeam && metadata.observer === undefined && metadata.onFault === undefined) {
    return rawInvokeCore(metadata, binding, interaction, mode, input, context, undefined, requestMeta);
  }
  const clock = hasSeam && metadata.tapTiming === "total" ? startSeamClock() : undefined;
  const correlation = metadata.observer === undefined ? undefined : observationCorrelation(metadata.observer, context);
  let validatedInput: JsonValue | undefined;
  let hostDetail: HostObservationContext | undefined;
  let denialStage = 0;
  let invalidInput: SanitizedSchemaIssue | undefined;
  let missReason: SeamMissReason | undefined;
  let resolvedMode: ModeResolution<Context> | undefined;
  try {
    const outcome = await rawInvokeCore(metadata, binding, interaction, mode, input, context, {
      onResolution: (resolution) => { resolvedMode = resolution; },
      onMiss: (reason) => { missReason = reason; },
      onValidatedInput: metadata.observer === undefined ? undefined : (normalized) => { validatedInput = normalized; },
      onInvalidInput: hasSeam ? (issue) => { invalidInput = issue; } : undefined,
      onDenialStage: hasSeam ? (stage) => { denialStage = stage; } : undefined,
      onHostDetail: metadata.observer === undefined ? undefined : (detail) => { hostDetail = detail; },
    }, requestMeta);
    if (hasSeam) {
      const elapsedNs = clock === undefined ? undefined : stopSeamClock(clock);
      const isRevoked = outcome.result.kind === "fault" && outcome.result.cause === "revoked";
      const fact = isRevoked || resolvedMode === undefined
        ? buildSeamMissFact(metadata.manifest, isRevoked ? "revoked" : (missReason ?? "unknown-interaction"), metadata.trustTier, metadata.callerName, elapsedNs)
        : buildInvokedSeamFact(resolvedMode.seamHeader, outcome, denialStage, invalidInput, elapsedNs);
      await emitSeamFact(metadata.tap, metadata.audit, fact, context);
    }
    if (metadata.observer !== undefined) {
      const descriptor = resolvedMode?.actual.contract;
      await publishObservation(
        metadata.observer, outcome,
        descriptor?.reads ?? [], descriptor?.changes ?? [], correlation, validatedInput, hostDetail,
      );
    }
    if (metadata.onFault !== undefined && outcome.result.kind === "fault") {
      const diagnostic = getHostFaultDiagnostic(outcome);
      if (diagnostic !== undefined) {
        try {
          await metadata.onFault(Object.freeze({ ...diagnostic, realizationId: outcome.realizationId, context }));
        } catch {
          // Host fault listeners must never alter execution truth.
        }
      }
    }
    return outcome;
  } catch (error) {
    if (hasSeam && missReason !== undefined) {
      const elapsedNs = clock === undefined ? undefined : stopSeamClock(clock);
      const fact = buildSeamMissFact(metadata.manifest, missReason, metadata.trustTier, metadata.callerName, elapsedNs);
      await emitSeamFact(metadata.tap, metadata.audit, fact, context);
    }
    throw error;
  }
}

function admissionDenialCode(code: unknown): string {
  return typeof code === "string" && code.trim().length > 0 ? code : "CALL_NOT_ADMITTED";
}

async function rawInvokeCore<Context>(
  metadata: BindingMetadata<Context>,
  binding: object,
  interaction: ResolvedBindingInteraction,
  mode: InteractionMode,
  rawInput: unknown,
  context: Context,
  hooks?: InvokeHooks<Context>,
  rawRequestMeta?: RequestInvocationMeta,
): Promise<RawInvocationOutcome> {
  const { resolution, miss } = resolveMode(metadata, binding, interaction, mode);
  if (!resolution) {
    hooks?.onMiss?.(miss ?? "unknown-interaction");
    throw new InteractionFault("invalid-invocation", "not-started", "resolved interaction or mode does not belong to this Binding");
  }
  hooks?.onResolution?.(resolution);
  if (invocationRevoked(metadata, context)) return faultOutcome(metadata, resolution.manifest, "not-started", "revoked");
  let requestMeta: RequestInvocationMeta | undefined;
  try {
    requestMeta = normalizeRequestInvocationMeta(rawRequestMeta, mode);
  } catch (error) {
    return faultOutcome(metadata, resolution.manifest, "not-started", "invalid-invocation", error);
  }
  let input: JsonValue;
  try {
    input = portableInput(rawInput, resolution, hooks?.onInvalidInput);
    hooks?.onValidatedInput?.(input);
  } catch (error) {
    return faultOutcome(metadata, resolution.manifest, "not-started", error instanceof InteractionFault ? error.cause : "invalid-input", error);
  }
  let admissionError: unknown;
  const { decision, stage, stageCount, revoked: revokedDuringAdmission } = await runAdmission(
    metadata, resolution, input, context,
    (error) => { admissionError = error; },
  );
  if (revokedDuringAdmission) return faultOutcome(metadata, resolution.manifest, "not-started", "revoked");
  if (!decision) {
    if (admissionError !== undefined) hooks?.onHostDetail?.({ faultDiagnostic: admissionError });
    return faultOutcome(metadata, resolution.manifest, "not-started", "admission-failed", admissionError);
  }
  if (decision.decision === "deny") {
    hooks?.onDenialStage?.(stage);
    const code = admissionDenialCode(decision.code);
    if (typeof decision.reason === "string") hooks?.onHostDetail?.({ denialReason: decision.reason });
    return makeOutcome(metadata, resolution.manifest, "not-started", { kind: "denied", code });
  }
  hooks?.onDenialStage?.(stageCount);
  const authorizedContext = "context" in decision ? decision.context as Context : context;
  if (invocationRevoked(metadata, authorizedContext)) return faultOutcome(metadata, resolution.manifest, "not-started", "revoked");

  if (metadata.coordinator !== undefined) {
    const request = Object.freeze({
      policy: Object.freeze(outcomeBase(metadata, resolution.manifest)),
      interaction: bindingDescriptions(metadata.manifest).find((entry) =>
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
        if (invocationRevoked(metadata, authorizedContext)) {
          dispatchedOutcome = faultOutcome(metadata, resolution.manifest, "not-started", "revoked");
          dispatchedDetail = undefined;
          return dispatchedOutcome;
        }
        dispatchedOutcome = await dispatchInvocation(
          metadata, resolution, mode, input, authorizedContext,
          hooks?.onHostDetail === undefined ? undefined : (detail) => { dispatchedDetail = detail; },
          requestMeta,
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
      if (execution === undefined && invocationRevoked(metadata, authorizedContext)) {
        return faultOutcome(metadata, resolution.manifest, "not-started", "revoked");
      }
      const passedThrough = dispatchedOutcome !== undefined && coordinated === dispatchedOutcome;
      const checked = checkedCoordinatedOutcome(coordinated, request);
      if (passedThrough) {
        if (dispatchedOutcome !== undefined) copyHostFaultDiagnostic(dispatchedOutcome, checked);
        if (dispatchedDetail !== undefined) hooks?.onHostDetail?.(dispatchedDetail);
      }
      return checked;
    } catch (error) {
      closed = true;
      if (error !== undefined) hooks?.onHostDetail?.({ faultDiagnostic: error });
      return faultOutcome(metadata, resolution.manifest, "unknown", "realization-failed", error);
    }
  }
  return dispatchInvocation(metadata, resolution, mode, input, authorizedContext, hooks?.onHostDetail, requestMeta);
}

function requestFaultCause(error: unknown): InteractionFaultCause {
  if (error !== null && typeof error === "object") {
    try {
      const code = (error as { code?: unknown }).code;
      if (code === "CONTROL_IDEMPOTENCY_CONFLICT") return "idempotency-conflict";
      if (code === "CONTROL_IDEMPOTENCY_FENCED") return "idempotency-fenced";
      if (code === "CONTROL_PRECONDITION_FAILED") return "precondition-failed";
      if (code === "CONTROL_REVOKED") return "revoked";
    } catch {
      return "request-failed";
    }
  }
  return "request-failed";
}

async function dispatchInvocation<Context>(
  metadata: BindingMetadata<Context>, resolution: ModeResolution<Context>,
  mode: InteractionMode, input: JsonValue, context: Context,
  onHostDetail?: (detail: HostObservationContext) => void,
  requestMeta?: RequestInvocationMeta,
): Promise<RawInvocationOutcome> {
  if (mode === "request") {
    try {
      const policy = requestInvocationPolicy(metadata, resolution);
      const rawProposal = requestMeta === undefined
        ? await resolution.actual.request!.execute(input, context, policy)
        : await resolution.actual.request!.execute(input, context, policy, requestMeta);
      const proposal = normalizeJson(rawProposal, `${resolution.actual.contract.id}.proposal`);
      const previewIssues = validateSchemaValue(resolution.actual.request!.previewSchema, proposal, `${resolution.actual.contract.id}.proposal`);
      if (previewIssues.length > 0) {
        return faultOutcome(
          metadata,
          resolution.manifest,
          "not-started",
          "request-failed",
          new Error(`proposal failed previewSchema validation at ${previewIssues[0]!.path}: ${previewIssues[0]!.message}`),
        );
      }
      return makeOutcome(metadata, resolution.manifest, "not-started", { kind: "proposed", proposal });
    } catch (error) {
      if (error !== undefined) onHostDetail?.({ faultDiagnostic: error });
      return faultOutcome(metadata, resolution.manifest, "not-started", requestFaultCause(error), error);
    }
  }

  try {
    const raw = await resolution.actual.direct!.execute(input, context);
    const native = nativeDispatchOutcomeRecord(raw);
    if (native?.kind === "denied") {
      if (native.reason !== undefined) onHostDetail?.({ denialReason: native.reason });
      return makeOutcome(metadata, resolution.manifest, "not-started", { kind: "denied", code: native.code });
    }
    if (native?.kind === "fault") {
      if (native.diagnostic !== undefined) onHostDetail?.({ faultDiagnostic: native.diagnostic });
      return faultOutcome(metadata, resolution.manifest, native.certainty, "realization-failed", native.diagnostic);
    }
    if (native?.kind === "declared-error") {
      const actualSchema = resolution.actual.errorSchemas[native.code];
      if (actualSchema !== undefined && validateSchemaValue(actualSchema, native.details, `${resolution.actual.contract.id}.errors.${native.code}`).length === 0) {
        return makeOutcome(metadata, resolution.manifest, "completed", { kind: "declared-error", code: native.code, details: native.details });
      }
      return faultOutcome(metadata, resolution.manifest, "unknown", "invalid-realization-outcome");
    }
    const outputValue = native?.kind === "returned" ? native.value : raw;
    let output: JsonValue;
    try {
      output = normalizeJson(outputValue, `${resolution.actual.contract.id}.output`);
    } catch (error) {
      return faultOutcome(metadata, resolution.manifest, "unknown", "invalid-realization-outcome", error);
    }
    const actualIssues = validateSchemaValue(resolution.actual.contract.outputSchema, output, `${resolution.actual.contract.id}.output`);
    const expectedIssues = resolution.sameContract
      ? actualIssues
      : validateSchemaValue(resolution.expected.contract.outputSchema, output, `${resolution.actual.contract.id}.output`);
    if (actualIssues.length > 0 || expectedIssues.length > 0) {
      return faultOutcome(metadata, resolution.manifest, "unknown", "invalid-realization-outcome", new Error("direct output failed schema validation"));
    }
    return makeOutcome(metadata, resolution.manifest, "completed", { kind: "returned", value: output });
  } catch (error) {
    if (isAuthenticDeclaredError(error)) {
      const definition = definitionForDeclaredError(error);
      const actualSchema = resolution.actual.errorSchemas[error.code];
      if (
        definition === resolution.actual.definition &&
        actualSchema !== undefined &&
        error.interactionId === resolution.manifest.interactionId &&
        validateSchemaValue(actualSchema, error.details, `${error.interactionId}.errors.${error.code}`).length === 0
      ) {
        return makeOutcome(metadata, resolution.manifest, "completed", { kind: "declared-error", code: error.code, details: error.details });
      }
      return faultOutcome(metadata, resolution.manifest, "unknown", "invalid-realization-outcome", error);
    }
    if (error !== undefined) onHostDetail?.({ faultDiagnostic: error });
    return faultOutcome(metadata, resolution.manifest, "unknown", "realization-failed", error);
  }
}

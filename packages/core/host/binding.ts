import { assessInteraction } from "./assessment";
import { type InvocationCoordinator } from "./coordination";
import { type HostFaultListener } from "./fault-diagnostics";
import { snapshotObserver, type InvocationObserver } from "./observation";
import {
  SEAM_MISS_HOOK,
  buildSeamIdentityHeader,
  buildSeamMissFact,
  emitSeamFact,
  isSeamMissReason,
  snapshotAuditSink,
  snapshotSeamTap,
  validateHostStamp,
  validateTapTiming,
  type AuditSink,
  type SeamTap,
  type SnapshottedAuditSink,
  type TapTiming,
} from "./seam-tap";
import { createCatalog, createProgram, hashJson, type CatalogEntry, type JsonObject } from "@foxworth/boundary/program";
import { stampDiagnosticProvenance } from "#program/internal";
import { compareUtf8 } from "#program/internal";
import { HostError } from "./errors";
import { metadataForInstallation } from "./install";
import { metadataForProjection } from "./projection";
import type { Admission, BindResult, BindingController, BindingInvocation, InteractionInstallation, InteractionMode, Projection, ProjectionBinding, ProjectionBindingManifest, ProjectionBindingInteraction, ProjectionSelections, ResolvedBindingMode, ResolvedBindingInteraction, UnrealizedIssue } from "./types";
import { BindingMetadata, InteractionResolution, ModeEntry, ModeResolution, bindingMetadata, bindingRevoked, metadataForBinding, resolvedMetadata, validateFaultListener, validateRevocationPredicate } from "./binding-state";
import { createCaller } from "./caller";
import { rawInvoke } from "./dispatch";

export const PROJECTION_BINDING_DOMAIN = "boundary.projection-binding/v1";

export function assertProjectionBinding(value: unknown): void {
  metadataForBinding(value, "INVALID_ARTIFACT", "binding", "an authentic successful ProjectionBinding is required");
}

export function bindProjection<
  const Selections extends ProjectionSelections,
  Context = void,
>(
  projection: Projection<Selections>,
  installation: InteractionInstallation<Context>,
  options: Readonly<{
    admit: Admission<Context>;
    isRevoked?: (context: Context) => boolean;
    /** @deprecated Use `tap` and/or `audit` instead. */
    observation?: InvocationObserver<Context>;
    onFault?: HostFaultListener<Context>;
    coordinate?: InvocationCoordinator<Context>;
    tap?: SeamTap;
    tapTiming?: TapTiming;
    audit?: AuditSink<Context>;
    trustTier?: string;
    callerName?: string;
  }>,
): BindResult<Projection<Selections>["handles"], Context> {
  const projectionMeta = metadataForProjection(projection);
  const installationMeta = metadataForInstallation(installation);
  const admission = options?.admit;
  const observer = snapshotObserver(options?.observation);
  const tap = snapshotSeamTap(options?.tap);
  const rawTapTiming = validateTapTiming(options?.tapTiming);
  const tapTiming: TapTiming = rawTapTiming ?? (tap !== undefined ? "total" : "off");
  const audit = snapshotAuditSink(options?.audit);
  const trustTier = validateHostStamp(options?.trustTier, "trustTier");
  const callerName = validateHostStamp(options?.callerName, "callerName");
  const coordinator = options?.coordinate;
  if (coordinator !== undefined && typeof coordinator !== "function") {
    throw new TypeError("Binding coordinator must be a function");
  }
  const isRevoked = validateRevocationPredicate<Context>(options?.isRevoked);
  const onFault = validateFaultListener<Context>(options?.onFault);
  if (typeof admission !== "function") throw new HostError("INVALID_ADMISSION", "bindProjection.admit", "Binding requires an explicit admission function");
  const issues: UnrealizedIssue[] = [];
  const modeEntries: ModeEntry<Context>[] = [];
  const expectedById = new Map(
    projection.program.interactions.map((descriptor) => [
      descriptor.contract.id,
      descriptor,
    ]),
  );
  for (const entry of projectionMeta.aliases.values()) {
    const expected = expectedById.get(entry.interaction.interactionId)!;
    const actual = installationMeta.interactions.get(entry.interaction.interactionId);
    const assessment = assessInteraction(entry.interaction, expected.contract, actual && {
      contract: actual.contract,
      inputArity: actual.inputArity,
      direct: actual.direct !== undefined,
      request: actual.request !== undefined,
    }, installationMeta.state.revoked);
    issues.push(...assessment);
    if (assessment.length > 0 || !actual) continue;
    for (const mode of entry.interaction.modes) {
      const realization = (mode === "direct" ? actual.direct : actual.request)!;
      modeEntries.push(
        Object.freeze({
          alias: entry.alias,
          expected,
          actual,
          mode,
          realizationId: realization.realizationId,
        }),
      );
    }
  }
  if (issues.length > 0) {
    return Object.freeze({
      status: "unrealized",
      report: Object.freeze({
        projection: projection.manifest,
        installationId: installation.installationId,
        issues: Object.freeze(issues),
      }),
    });
  }

  return constructBinding(
    projection,
    installation,
    admission,
    observer,
    modeEntries,
    undefined,
    coordinator,
    { tap, tapTiming, audit, trustTier, callerName, isRevoked, onFault },
  );
}

/** Derive a caller capability without discarding its inherited admission or revocation. */
export function restrictBinding<
  const Selections extends ProjectionSelections,
  Context,
>(
  parent: ProjectionBinding<any, Context>,
  options: Readonly<{
    projection: Projection<Selections>;
    admit: Admission<Context>;
    isRevoked?: (context: Context) => boolean;
  }>,
): BindResult<Projection<Selections>["handles"], Context> {
  assertProjectionBinding(parent);
  const metadata = bindingMetadata.get(parent)! as BindingMetadata<Context>;
  const projection = options.projection;
  const admission = options.admit;
  const isRevoked = validateRevocationPredicate<Context>(options.isRevoked);
  const projectionMeta = metadataForProjection(projection);
  if (typeof admission !== "function") throw new HostError("INVALID_ADMISSION", "restrictBinding.admit", "Binding requires an explicit admission function");
  const issues: UnrealizedIssue[] = [];
  const modeEntries: ModeEntry<Context>[] = [];
  for (const entry of [...projectionMeta.aliases.values()].sort(
    (left, right) => compareUtf8(left.alias, right.alias),
  )) {
    const selected = entry.interaction;
    const source = metadata.interactions.get(selected.interactionId);
    const issue = (
      reason: UnrealizedIssue["reason"], message: string, mode?: InteractionMode,
    ) => {
      issues.push(Object.freeze({
        alias: entry.alias,
        interactionId: selected.interactionId,
        reason, message,
        ...(mode === undefined ? {} : { mode }),
      }));
    };
    if (metadata.installationState.revoked) {
      issue("installation-revoked", "the Installation was revoked before binding");
    } else if (bindingRevoked(metadata)) {
      issue("binding-revoked", "the parent Binding was revoked before restriction");
    }
    if (source === undefined) {
      issue("interaction-not-selected", "the parent Binding does not select this interaction");
      continue;
    }
    const first = [...source.byMode.values()][0]!;
    if (selected.expectedContractDigest !== first.manifest.expectedContractDigest) {
      issue("contract-not-selected", "the child must retain the parent's exact expected contract");
    }
    if (selected.inputArity !== source.public.inputArity) {
      issue("arity-not-selected", "the child must retain the parent's exact input arity");
    }
    for (const mode of selected.modes) {
      const resolution = source.byMode.get(mode);
      if (resolution === undefined) {
        issue("mode-not-selected", "the parent Binding does not select this mode", mode);
        continue;
      }
      modeEntries.push(Object.freeze({
        alias: entry.alias,
        expected: resolution.expected,
        actual: resolution.actual,
        mode,
        realizationId: resolution.manifest.realizationId,
      }));
    }
  }
  if (issues.length > 0 || bindingRevoked(metadata)) {
    return Object.freeze({
      status: "unrealized",
      report: Object.freeze({
        projection: projection.manifest,
        installationId: metadata.installation.installationId,
        issues: Object.freeze(issues),
      }),
    });
  }
  return constructBinding(
    projection, metadata.installation, admission, metadata.observer,
    modeEntries, metadata, metadata.coordinator,
    {
      tap: metadata.tap,
      tapTiming: metadata.tapTiming,
      audit: metadata.audit,
      trustTier: metadata.trustTier,
      callerName: metadata.callerName,
      isRevoked,
      onFault: metadata.onFault,
    },
  );
}

type SeamConfig<Context> = Readonly<{
  tap?: SeamTap;
  tapTiming: TapTiming;
  audit?: SnapshottedAuditSink<Context>;
  trustTier?: string;
  callerName?: string;
  isRevoked?: (context: Context) => boolean;
  onFault?: HostFaultListener<Context>;
}>;

function constructBinding<Selections extends ProjectionSelections, Context>(
  projection: Projection<Selections>,
  installation: InteractionInstallation<Context>,
  admission: Admission<Context>,
  observer: InvocationObserver<Context> | undefined,
  modeEntries: readonly ModeEntry<Context>[],
  parent?: BindingMetadata<Context>,
  coordinator: InvocationCoordinator<Context> | undefined = parent?.coordinator,
  seam: SeamConfig<Context> = {
    tap: parent?.tap,
    tapTiming: parent?.tapTiming ?? "off",
    audit: parent?.audit,
    trustTier: parent?.trustTier,
    callerName: parent?.callerName,
  },
): BindResult<Projection<Selections>["handles"], Context> {
  const projectionMeta = metadataForProjection(projection);
  const installationMeta = metadataForInstallation(installation);

  const actualDescriptors = [
    ...new Map(
      modeEntries.map((entry) => [
        entry.actual.descriptor.contract.id,
        entry.actual.descriptor,
      ]),
    ).values(),
  ];
  const actualProgram = createProgram(actualDescriptors);
  const actualAvailability: CatalogEntry[] = [];
  for (const descriptor of actualProgram.interactions) {
    const entries = modeEntries.filter(
      (entry) => entry.actual.contract.id === descriptor.contract.id,
    );
    const direct = entries.find((entry) => entry.mode === "direct");
    const request = entries.find((entry) => entry.mode === "request");
    actualAvailability.push({
      interactionId: descriptor.contract.id,
      ...(direct === undefined
        ? {}
        : { direct: { realizationId: direct.realizationId } }),
      ...(request === undefined
        ? {}
        : {
            request: {
              realizationId: request.realizationId,
              controlDigest: request.actual.request!.controlDigest,
              previewSchema: request.actual.request!.previewSchema,
            },
          }),
    });
  }
  const actualCatalog = createCatalog(actualProgram, actualAvailability);
  const manifestInteractions: ProjectionBindingInteraction[] = modeEntries
    .map((entry) =>
      Object.freeze({
        alias: entry.alias,
        interactionId: entry.actual.contract.id,
        expectedContractDigest: entry.expected.contractDigest,
        actualContractDigest: entry.actual.descriptor.contractDigest,
        inputArity: entry.actual.inputArity,
        mode: entry.mode,
        realizationId: entry.realizationId,
        ...(entry.mode === "request"
          ? {
              request: Object.freeze({
                controlDigest: entry.actual.request!.controlDigest,
                previewSchema: entry.actual.request!.previewSchema,
              }),
            }
          : {}),
      }),
    )
    .sort((left, right) => {
      const alias = compareUtf8(left.alias, right.alias);
      return alias === 0 ? compareUtf8(left.mode, right.mode) : alias;
    });
  const identity = Object.freeze({
    version: 1,
    projectionDigest: projection.projectionDigest,
    installationId: installation.installationId,
    installationDigest: installation.manifest.installationDigest,
    expectedProgramDigest: projection.program.programDigest,
    actualProgramDigest: actualProgram.programDigest,
    expectedProgram: projection.program,
    actualProgram,
    actualCatalog,
    interactions: Object.freeze(manifestInteractions),
  });
  const bindingDigest = hashJson(
    PROJECTION_BINDING_DOMAIN,
    identity as unknown as JsonObject,
  );
  const manifest: ProjectionBindingManifest = Object.freeze({
    ...identity,
    version: 1,
    bindingDigest,
  });

  if (installationMeta.state.revoked || (parent !== undefined && bindingRevoked(parent))) {
    const reason = installationMeta.state.revoked
      ? "installation-revoked" as const
      : "binding-revoked" as const;
    const message = installationMeta.state.revoked
      ? "the Installation was revoked before binding"
      : "the parent Binding was revoked before restriction";
    return Object.freeze({
      status: "unrealized",
      report: Object.freeze({
        projection: projection.manifest,
        installationId: installation.installationId,
        issues: Object.freeze(projection.manifest.interactions.map(selected =>
          Object.freeze({ alias: selected.alias, interactionId: selected.interactionId, reason, message }),
        )),
      }),
    });
  }

  const interactionResolutions = new Map<string, InteractionResolution<Context>>();
  let binding!: ProjectionBinding<any, Context>;
  const state = { revoked: false };
  const bindingObject = {
    manifest,
    connect() {
      return createCaller(binding);
    },
    resolve(interactionId: string) {
      return interactionResolutions.get(interactionId)?.public;
    },
    async invoke(invocation: BindingInvocation, context?: Context) {
      if (
        !invocation ||
        typeof invocation !== "object" ||
        (invocation.mode !== "direct" && invocation.mode !== "request")
      ) {
        throw new HostError(
          "INVALID_INVOCATION",
          "invocation",
          "raw invocation requires a resolved interaction, mode, and input",
        );
      }
      return rawInvoke(
        binding,
        invocation.interaction,
        invocation.mode,
        invocation.input,
        context as Context,
        invocation.requestMeta,
      );
    },
  };
  Object.defineProperty(bindingObject, SEAM_MISS_HOOK, {
    enumerable: false,
    configurable: false,
    writable: false,
    value: async (reason: unknown, context: Context) => {
      if (!isSeamMissReason(reason)) return;
      if (seam.tap === undefined && seam.audit === undefined) return;
      const fact = buildSeamMissFact(
        manifest,
        reason,
        seam.trustTier,
        seam.callerName,
        seam.tapTiming === "total" ? 0 : undefined,
      );
      await emitSeamFact(seam.tap, seam.audit, fact, context);
    },
  });
  stampDiagnosticProvenance(bindingObject, "ProjectionBinding");
  binding = Object.freeze(bindingObject) as unknown as ProjectionBinding<any, Context>;
  const controller: BindingController = Object.freeze({
    get revoked() {
      return state.revoked;
    },
    revoke() {
      if (state.revoked) return false;
      state.revoked = true;
      return true;
    },
  });
  bindingMetadata.set(binding, {
    projection,
    installation,
    installationState: installationMeta.state,
    manifest,
    admission,
    ...(observer === undefined ? {} : { observer }),
    ...(seam.tap === undefined ? {} : { tap: seam.tap }),
    tapTiming: seam.tapTiming,
    ...(seam.audit === undefined ? {} : { audit: seam.audit }),
    ...(seam.trustTier === undefined ? {} : { trustTier: seam.trustTier }),
    ...(seam.callerName === undefined ? {} : { callerName: seam.callerName }),
    ...(coordinator === undefined ? {} : { coordinator }),
    interactions: interactionResolutions,
    state,
    ...(parent === undefined ? {} : { parent }),
    ...(seam.isRevoked === undefined ? {} : { isRevoked: seam.isRevoked }),
    ...(seam.onFault === undefined ? {} : { onFault: seam.onFault }),
  });
  for (const entry of projectionMeta.aliases.values()) {
    const manifestModes = manifestInteractions.filter(
      (interaction) => interaction.interactionId === entry.interaction.interactionId,
    );
    const publicModes: ResolvedBindingMode[] = manifestModes.map((interaction) =>
      Object.freeze({
        mode: interaction.mode,
        realizationId: interaction.realizationId,
        expectedContractDigest: interaction.expectedContractDigest,
        actualContractDigest: interaction.actualContractDigest,
        ...(interaction.request === undefined
          ? {}
          : { request: interaction.request }),
      }),
    );
    const publicResolution: ResolvedBindingInteraction = Object.freeze({
      interactionId: entry.interaction.interactionId,
      inputArity: entry.interaction.inputArity,
      modes: Object.freeze(publicModes),
    });
    const byMode = new Map<InteractionMode, ModeResolution<Context>>();
    for (const manifestEntry of manifestModes) {
      const source = modeEntries.find(
        (candidate) =>
          candidate.actual.contract.id === manifestEntry.interactionId &&
          candidate.mode === manifestEntry.mode,
      )!;
      byMode.set(
        manifestEntry.mode,
        Object.freeze({
          manifest: manifestEntry,
          expected: source.expected,
          actual: source.actual,
          sameContract:
            manifestEntry.expectedContractDigest ===
            manifestEntry.actualContractDigest,
          seamHeader: buildSeamIdentityHeader(
            manifest,
            manifestEntry,
            source.actual.contract.reads,
            source.actual.contract.changes,
            seam.callerName,
            seam.trustTier,
          ),
        }),
      );
    }
    interactionResolutions.set(
      entry.interaction.interactionId,
      Object.freeze({ public: publicResolution, byMode }),
    );
    resolvedMetadata.set(publicResolution, {
      binding,
      interactionId: entry.interaction.interactionId,
    });
  }
  return Object.freeze({ status: "bound", binding, controller });
}

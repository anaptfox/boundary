import { type InvocationCoordinator } from "./coordination";
import { rejectWithForeignInstanceCheck, type HostDiagnosticCode } from "./errors";
import { type HostFaultListener } from "./fault-diagnostics";
import { type InvocationObserver } from "./observation";
import {
  type SeamIdentityHeader,
  type SeamTap,
  type SnapshottedAuditSink,
  type TapTiming,
} from "./seam-tap";
import { type InteractionDescriptor } from "@foxworth/boundary/program";
import type { ActualInteractionResolution, Admission, InteractionInstallation, InteractionMode, ProjectionBindingManifest, ProjectionBindingInteraction, RealizationId, ResolvedBindingInteraction } from "./types";

export type ModeResolution<Context> = Readonly<{
  manifest: ProjectionBindingInteraction;
  expected: InteractionDescriptor;
  actual: ActualInteractionResolution<Context>;
  sameContract: boolean;
  seamHeader: SeamIdentityHeader;
}>;

export type InteractionResolution<Context> = Readonly<{
  public: ResolvedBindingInteraction;
  byMode: ReadonlyMap<InteractionMode, ModeResolution<Context>>;
}>;

export type BindingMetadata<Context> = Readonly<{
  projection: object;
  installation: InteractionInstallation<Context>;
  installationState: { revoked: boolean };
  manifest: ProjectionBindingManifest;
  admission: Admission<Context>;
  observer?: InvocationObserver<Context>;
  onFault?: HostFaultListener<Context>;
  tap?: SeamTap;
  tapTiming: TapTiming;
  audit?: SnapshottedAuditSink<Context>;
  trustTier?: string;
  callerName?: string;
  coordinator?: InvocationCoordinator<Context>;
  interactions: ReadonlyMap<string, InteractionResolution<Context>>;
  state: { revoked: boolean };
  parent?: BindingMetadata<Context>;
  isRevoked?: (context: Context) => boolean;
}>;

export type ModeEntry<Context> = Readonly<{
  alias: string;
  expected: InteractionDescriptor;
  actual: ActualInteractionResolution<Context>;
  mode: InteractionMode;
  realizationId: RealizationId;
}>;

export const bindingMetadata = new WeakMap<object, BindingMetadata<any>>();

export const resolvedMetadata = new WeakMap<
  object,
  Readonly<{ binding: object; interactionId: string }>
>();

export function validateRevocationPredicate<Context>(
  value: unknown,
): ((context: Context) => boolean) | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "function") {
    throw new TypeError("Binding isRevoked predicate must be a function");
  }
  return value as (context: Context) => boolean;
}

export function validateFaultListener<Context>(
  value: unknown,
): HostFaultListener<Context> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "function") {
    throw new TypeError("Binding onFault listener must be a function");
  }
  return value as HostFaultListener<Context>;
}

export function metadataForBinding<Context = any>(
  value: unknown,
  fallbackCode: HostDiagnosticCode,
  path: string,
  fallbackMessage: string,
): BindingMetadata<Context> {
  const metadata = value !== null && typeof value === "object"
    ? bindingMetadata.get(value)
    : undefined;
  if (!metadata) {
    rejectWithForeignInstanceCheck(
      fallbackCode,
      path,
      fallbackMessage,
      value,
      "ProjectionBinding",
    );
  }
  return metadata as BindingMetadata<Context>;
}

export function bindingRevoked(metadata: BindingMetadata<any>): boolean {
  let current: BindingMetadata<any> | undefined = metadata;
  while (current !== undefined) {
    if (current.state.revoked || current.installationState.revoked) return true;
    current = current.parent;
  }
  return false;
}

/** Check controller/installation revocation plus stateless host `isRevoked(context)` oldest-parent-to-child, failing closed on throw. */
export function invocationRevoked<Context>(
  metadata: BindingMetadata<Context>,
  context: Context,
): boolean {
  if (bindingRevoked(metadata)) return true;
  const predicates: Array<(context: Context) => boolean> = [];
  for (
    let current: BindingMetadata<Context> | undefined = metadata;
    current !== undefined;
    current = current.parent
  ) {
    if (current.isRevoked !== undefined) predicates.push(current.isRevoked);
  }
  for (let index = predicates.length - 1; index >= 0; index -= 1) {
    try {
      if (predicates[index]!(context) !== false) return true;
    } catch {
      return true;
    }
  }
  return false;
}

import { controlError, type ControlDiagnosticCode, type ControlError } from "./errors";

/**
 * Non-authoritative diagnostic provenance symbol shared across Boundary modules.
 *
 * Security invariant:
 * - Never consulted on admission or trust-verification paths; all authenticity
 *   checks stay scoped to module-private `WeakSet` / `WeakMap` registries.
 * - Inspected only after a module-private check has already rejected a value,
 *   solely to distinguish dual-loaded `@foxworth/boundary` copies from forgery.
 */
export const INSTANCE_DIAGNOSTIC_SYMBOL = Symbol.for(
  "@foxworth/boundary/instance-diagnostic",
);

const BOUNDARY_VERSION = "0.3.0";

function createInstanceId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const suffix = uuid
    ? uuid.slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `boundary:${BOUNDARY_VERSION}:${suffix}`;
}

export const LOCAL_INSTANCE_ID = createInstanceId();

export type InstanceDiagnosticKind = "ControlRequester" | "ResolvedControl";

export type InstanceDiagnostic = Readonly<{
  readonly instanceId: string;
  readonly version: string;
  readonly kind: string;
}>;

/** Stamp non-enumerable, immutable diagnostic provenance on a capability artifact. */
export function stampInstanceDiagnostic<Value extends object>(
  target: Value,
  kind: InstanceDiagnosticKind,
): Value {
  Object.defineProperty(target, INSTANCE_DIAGNOSTIC_SYMBOL, {
    value: Object.freeze({
      instanceId: LOCAL_INSTANCE_ID,
      version: BOUNDARY_VERSION,
      kind,
    }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return target;
}

function readForeignProvenance(value: unknown): InstanceDiagnostic | undefined {
  if (value === null || typeof value !== "object") return undefined;
  try {
    const desc = Reflect.getOwnPropertyDescriptor(
      value,
      INSTANCE_DIAGNOSTIC_SYMBOL,
    );
    if (!desc || !("value" in desc)) return undefined;
    const info = desc.value as Record<string, unknown> | null;
    if (info === null || typeof info !== "object") return undefined;
    const instanceId =
      typeof info["instanceId"] === "string" ? info["instanceId"] : undefined;
    const version =
      typeof info["version"] === "string" ? info["version"] : undefined;
    const kind = typeof info["kind"] === "string" ? info["kind"] : undefined;
    if (!instanceId || !version || !kind) return undefined;
    // Copying our own instanceId onto a forged plain object must remain a
    // local forgery failure rather than being mislabeled a duplicate instance.
    if (instanceId === LOCAL_INSTANCE_ID) return undefined;
    return Object.freeze({ instanceId, version, kind });
  } catch {
    return undefined;
  }
}

/** Build a rejection ControlError, upgrading foreign provenance to `DUPLICATE_BOUNDARY_INSTANCE`. */
export function rejectWithInstanceDiagnostic(
  fallbackCode: ControlDiagnosticCode,
  path: string,
  fallbackMessage: string,
  value: unknown,
  expectedKind: InstanceDiagnosticKind,
): ControlError {
  const foreign = readForeignProvenance(value);
  if (foreign) {
    return controlError(
      "DUPLICATE_BOUNDARY_INSTANCE",
      path,
      `expected ${expectedKind} from Boundary instance ${LOCAL_INSTANCE_ID} (v${BOUNDARY_VERSION}), ` +
        `but received ${foreign.kind} minted by a different Boundary instance ${foreign.instanceId} ` +
        `(v${foreign.version}). Boundary enforces module-instance authenticity and never shares trust ` +
        `across copies. Declare "@foxworth/boundary" in peerDependencies (not dependencies) in ` +
        `reusable libraries, externalize "@foxworth/boundary" in library builds, and deduplicate ` +
        `lockfile resolutions.`,
    );
  }
  return controlError(fallbackCode, path, fallbackMessage);
}

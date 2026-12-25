/**
 * Non-authoritative diagnostic provenance for distinguishing a dual-loaded
 * `@foxworth/boundary` instance from genuine forgery.
 *
 * SECURITY INVARIANT:
 * - NEVER read on the admission / trust-verification path.
 * - ALL authenticity checks MUST use module-private WeakSet / WeakMap / Symbol.
 * - Read ONLY AFTER a module-private check has ALREADY rejected the value.
 * - NEVER stamped on JSON wire envelopes, manifests, or RawInvocationOutcome.
 */
export const DIAGNOSTIC_PROVENANCE_SYMBOL = Symbol.for(
  "@foxworth/boundary/instance-diagnostic",
);

const DIAGNOSTIC_PROVENANCE_REGISTRY_SYMBOL = Symbol.for(
  "@foxworth/boundary/instance-diagnostic-registry",
);

export const LOCAL_BOUNDARY_VERSION = "0.5.0";

export type DiagnosticProvenance = Readonly<{
  readonly instanceId: string;
  readonly version: string;
  readonly kind: string;
}>;

const INSTANCE_COUNTER_SYMBOL = Symbol.for(
  "@foxworth/boundary/instance-counter",
);

function createLocalInstanceId(version: string): string {
  let seq = 1;
  try {
    const g = globalThis as Record<symbol, unknown>;
    const prev =
      typeof g[INSTANCE_COUNTER_SYMBOL] === "number"
        ? (g[INSTANCE_COUNTER_SYMBOL] as number)
        : 0;
    seq = prev + 1;
    g[INSTANCE_COUNTER_SYMBOL] = seq;
  } catch {
    // Restricted globalThis; fall back to 1.
  }
  return `boundary:${version}:${seq}`;
}

export const LOCAL_INSTANCE_ID = createLocalInstanceId(LOCAL_BOUNDARY_VERSION);

const provenanceCache = new Map<string, DiagnosticProvenance>();

function localProvenance(kind: string): DiagnosticProvenance {
  let entry = provenanceCache.get(kind);
  if (!entry) {
    entry = Object.freeze({
      instanceId: LOCAL_INSTANCE_ID,
      version: LOCAL_BOUNDARY_VERSION,
      kind,
    });
    provenanceCache.set(kind, entry);
  }
  return entry;
}

function getDiagnosticRegistry(): WeakMap<object, unknown> | undefined {
  try {
    const globalRecord = globalThis as Record<symbol, unknown>;
    const existing = globalRecord[DIAGNOSTIC_PROVENANCE_REGISTRY_SYMBOL];
    if (existing instanceof WeakMap) return existing;
    const created = new WeakMap<object, unknown>();
    Object.defineProperty(globalRecord, DIAGNOSTIC_PROVENANCE_REGISTRY_SYMBOL, {
      value: created,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    return created;
  } catch {
    return undefined;
  }
}

/**
 * Stamp a non-wire capability/definition object with non-enumerable diagnostic provenance.
 * Must be called before `Object.freeze(target)`.
 */
export function stampDiagnosticProvenance<T extends object>(
  target: T,
  kind: string,
): T {
  Object.defineProperty(target, DIAGNOSTIC_PROVENANCE_SYMBOL, {
    value: localProvenance(kind),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return target;
}

/**
 * Record diagnostic provenance in a WeakMap side-table without adding own symbols
 * (for frozen pure-JSON artifacts such as `PortableSchema`).
 */
export function recordDiagnosticProvenance<T extends object>(
  target: T,
  kind: string,
): T {
  const registry = getDiagnosticRegistry();
  if (registry) {
    try {
      WeakMap.prototype.set.call(registry, target, localProvenance(kind));
    } catch {
      // Ignore restricted environments; trust remains unaffected.
    }
  }
  return target;
}

function ownStringData(source: object, key: string): string | undefined {
  const desc = Reflect.getOwnPropertyDescriptor(source, key);
  if (
    !desc ||
    !("value" in desc) ||
    typeof desc.value !== "string" ||
    desc.value.length === 0 ||
    desc.value.length > 128
  ) {
    return undefined;
  }
  return desc.value;
}

function extractForeignProvenance(raw: unknown): DiagnosticProvenance | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const instanceId = ownStringData(raw, "instanceId");
  const version = ownStringData(raw, "version");
  const kind = ownStringData(raw, "kind");
  if (!instanceId || !version || !kind) return undefined;
  if (!instanceId.startsWith("boundary:")) return undefined;
  // Anti-spoofing: if an attacker copied OUR OWN instanceId from a legitimate
  // object onto a forged object, treat it as same-instance forgery, not a duplicate copy.
  if (instanceId === LOCAL_INSTANCE_ID) return undefined;
  return Object.freeze({ instanceId, version, kind });
}

/**
 * Safely inspect diagnostic provenance ONLY on a rejection path.
 * Never throws, even if an attacker attached a hostile getter or Proxy.
 */
export function readForeignProvenance(
  value: unknown,
): DiagnosticProvenance | undefined {
  if (value === null || typeof value !== "object") return undefined;
  try {
    const desc = Reflect.getOwnPropertyDescriptor(
      value,
      DIAGNOSTIC_PROVENANCE_SYMBOL,
    );
    if (desc && "value" in desc) {
      return extractForeignProvenance(desc.value);
    }
    const registry = getDiagnosticRegistry();
    if (registry) {
      return extractForeignProvenance(WeakMap.prototype.get.call(registry, value));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function formatDuplicateBoundaryInstanceMessage(
  expectedKind: string,
  foreign: DiagnosticProvenance,
): string {
  return (
    `expected ${expectedKind} from Boundary instance ${LOCAL_INSTANCE_ID} (v${LOCAL_BOUNDARY_VERSION}), ` +
    `but received ${foreign.kind} minted by a different Boundary instance ${foreign.instanceId} (v${foreign.version}). ` +
    `Boundary enforces module-instance authenticity and never shares trust across copies. ` +
    `Remediation: declare "@foxworth/boundary" in peerDependencies (not dependencies) in reusable libraries, ` +
    `externalize "@foxworth/boundary" and /^@foxworth\\/boundary\\// in library builds, and deduplicate lockfile resolutions ` +
    `(see docs/guides/local-consumers.md#bundling-and-publishing).`
  );
}

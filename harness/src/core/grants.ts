import {
  hashJson,
  type InteractionMode,
  type ProjectionBindingManifest,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import { constantTimeStringEquals } from "./capabilities";
import { createRequestId, errorEnvelope } from "./envelopes";
import type {
  AuthenticateGrantRequest,
  AuthenticatedGrant,
  AuthorizeGrantRequest,
  AuthorizeGrantResult,
  CreateGrantInput,
  DerivedGrantBinding,
  GrantPresentation,
  GrantRecord,
  GrantRegistry,
  GrantRegistryOptions,
  GrantScope,
} from "./grant-types";

export type {
  AuthenticateGrantRequest,
  AuthenticatedGrant,
  AuthorizeGrantRequest,
  AuthorizeGrantResult,
  CreateGrantInput,
  DerivedGrantBinding,
  GrantAuthorizer,
  GrantPresentation,
  GrantPreset,
  GrantRecord,
  GrantRegistry,
  GrantRegistryOptions,
  GrantScope,
} from "./grant-types";

type StoredGrant = Omit<GrantRecord, "token">;

function randomToken(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeScope(scope: GrantScope | undefined): GrantScope {
  return Object.freeze({
    ...(scope?.locations ? { locations: Object.freeze([...scope.locations]) } : {}),
    ...(scope?.resources ? { resources: Object.freeze([...scope.resources]) } : {}),
    ...(scope?.metadata ? { metadata: scope.metadata } : {}),
  });
}

/**
 * Domain-separated SHA-256 digest for bearer grant tokens so registries and
 * persistent stores never need to retain plaintext secrets at rest.
 */
export function hashGrantToken(token: string): Sha256Digest {
  return hashJson("boundary.harness.grant-token/v1", token);
}

/**
 * Deterministic SHA-256 digest binding a grant's human label to its exact
 * applied authority (`bindingDigest`, interactions, modes, and scope).
 */
export function computeGrantSnapshotDigest(
  grant: Pick<
    AuthenticatedGrant,
    "label" | "preset" | "bindingDigest" | "interactions" | "modes" | "scope"
  >,
): Sha256Digest {
  return hashJson("boundary.harness.grant-snapshot/v1", {
    label: grant.label,
    preset: grant.preset ?? null,
    bindingDigest: grant.bindingDigest,
    interactions: [...grant.interactions].sort(),
    modes: [...grant.modes].sort(),
    scope: {
      locations: grant.scope.locations ? [...grant.scope.locations].sort() : null,
      resources: grant.scope.resources ? [...grant.scope.resources].sort() : null,
      metadata: grant.scope.metadata ?? null,
    },
  });
}

function modesByInteraction(
  manifest: ProjectionBindingManifest,
): Map<string, Set<InteractionMode>> {
  const map = new Map<string, Set<InteractionMode>>();
  for (const item of manifest.interactions) {
    let modes = map.get(item.interactionId);
    if (!modes) {
      modes = new Set<InteractionMode>();
      map.set(item.interactionId, modes);
    }
    modes.add(item.mode);
  }
  return map;
}

/**
 * Validate that a grant's presentation matches its cryptographic snapshot AND
 * the live Binding manifest before displaying or honoring it.
 */
export function validateGrantPresentation(
  grant: AuthenticatedGrant,
  liveManifest: ProjectionBindingManifest,
  nowIso = new Date().toISOString(),
): GrantPresentation {
  let driftReason: string | undefined;
  const expectedSnapshot = computeGrantSnapshotDigest(grant);

  if (grant.revokedAt !== undefined) {
    driftReason = "grant_revoked";
  } else if (grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= Date.parse(nowIso)) {
    driftReason = "grant_expired";
  } else if (grant.snapshotDigest !== expectedSnapshot) {
    driftReason = "snapshot_digest_mismatch";
  } else if (grant.bindingDigest !== liveManifest.bindingDigest) {
    driftReason = "binding_digest_drifted";
  } else {
    const manifestModes = modesByInteraction(liveManifest);
    for (const id of grant.interactions) {
      const targetModes = manifestModes.get(id);
      if (!targetModes) {
        driftReason = `interaction_missing:${id}`;
        break;
      }
      if (!grant.modes.some((mode) => targetModes.has(mode))) {
        driftReason = `mode_unavailable:${id}`;
        break;
      }
    }
  }

  return Object.freeze({
    grantId: grant.grantId,
    label: grant.label,
    ...(grant.preset === undefined ? {} : { preset: grant.preset }),
    bindingDigest: grant.bindingDigest,
    interactions: grant.interactions,
    modes: grant.modes,
    scope: grant.scope,
    snapshotDigest: grant.snapshotDigest,
    createdAt: grant.createdAt,
    ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }),
    ...(grant.revokedAt === undefined ? {} : { revokedAt: grant.revokedAt }),
    valid: driftReason === undefined,
    ...(driftReason === undefined ? {} : { driftReason }),
  });
}

/**
 * Build a Boundary `isRevoked(context)` predicate that rechecks grant revocation
 * on every invocation. A context without a grant ID (such as an owner call) is
 * not revoked; an unknown grant ID is.
 */
export function createGrantRevocationGuard<Context>(
  registry: Pick<GrantRegistry, "isGrantRevoked">,
  extractGrantId: (context: Context) => string | undefined,
): (context: Context) => boolean {
  return (context) => {
    const grantId = extractGrantId(context);
    return grantId === undefined ? false : registry.isGrantRevoked(grantId);
  };
}

/**
 * Scoped capability grant registry backed by Boundary Binding manifests and
 * optional narrowed Bindings (`restrictBinding`), enforcing owner-only
 * exclusion, confirm-first gates, and hash-at-rest token verification.
 */
export function createGrantRegistry(
  options: GrantRegistryOptions,
): GrantRegistry {
  const clock = options.clock ?? (() => new Date().toISOString());
  const hashToken = options.hashToken ?? hashGrantToken;
  const presets = new Map((options.presets ?? []).map((preset) => [preset.id, preset]));
  const ownerOnly = new Set(options.ownerOnly ?? []);
  const confirmFirst = new Set(options.confirmFirst ?? []);
  const manifestModes = modesByInteraction(options.manifest);

  const records = new Map<
    string,
    { grant: StoredGrant; tokenHash: string; derived?: DerivedGrantBinding }
  >();

  async function createGrant(
    input: CreateGrantInput,
  ): Promise<Readonly<{ grant: GrantRecord; presentation: GrantPresentation }>> {
    if (!input.label.trim()) {
      throw new TypeError("grant label must be non-empty");
    }
    const preset = input.preset ? presets.get(input.preset) : undefined;
    if (input.preset && !preset) {
      throw new TypeError(`unknown grant preset: ${input.preset}`);
    }

    const interactions = Object.freeze([
      ...new Set(input.interactions ?? preset?.interactions ?? []),
    ]);
    if (interactions.length === 0) {
      throw new TypeError("grant must include at least one interaction");
    }
    const rawModes: readonly InteractionMode[] = input.modes ?? preset?.modes ?? ["direct"];
    const modes: readonly InteractionMode[] = Object.freeze([...new Set<InteractionMode>(rawModes)]);
    if (modes.length === 0) {
      throw new TypeError("grant must include at least one mode");
    }

    for (const id of interactions) {
      if (ownerOnly.has(id)) {
        throw new Error(`owner-only interaction "${id}" cannot be delegated via a grant`);
      }
      const targetModes = manifestModes.get(id);
      if (!targetModes) {
        throw new Error(`interaction "${id}" is not exposed by the live Binding manifest`);
      }
      if (confirmFirst.has(id) && modes.includes("direct")) {
        throw Object.assign(
          new Error(
            `CONFIRMATION_REQUIRED: reviewed interaction "${id}" requires a request-only grant (mode: "request").`,
          ),
          { code: "CONFIRMATION_REQUIRED", disposition: "policy_deny" },
        );
      }
      if (!modes.some((mode) => targetModes.has(mode))) {
        throw new Error(`interaction "${id}" does not support any requested grant mode`);
      }
    }

    const scope = normalizeScope(input.scope);
    const createdAt = clock();
    const base = {
      label: input.label.trim(),
      ...(preset ? { preset: preset.id } : {}),
      bindingDigest: options.manifest.bindingDigest,
      interactions,
      modes,
      scope,
    };
    const snapshotDigest = computeGrantSnapshotDigest(base);
    const token = input.token ?? `bg_${randomToken()}`;
    const storedGrant: StoredGrant = Object.freeze({
      version: 1 as const,
      grantId: createRequestId("grant"),
      ...base,
      snapshotDigest,
      createdAt,
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    });
    const grant: GrantRecord = Object.freeze({
      ...storedGrant,
      token,
    });

    const derived = options.deriveBinding ? await options.deriveBinding(grant) : undefined;
    records.set(storedGrant.grantId, {
      grant: storedGrant,
      tokenHash: hashToken(token),
      derived,
    });
    const presentation = validateGrantPresentation(storedGrant, options.manifest, createdAt);
    return Object.freeze({ grant, presentation });
  }

  function authenticateGrant(request: AuthenticateGrantRequest): AuthorizeGrantResult {
    const requestId = request.requestId ?? createRequestId();
    const now = clock();
    const presentedHash = hashToken(request.token);

    let matched: { grant: StoredGrant; tokenHash: string; derived?: DerivedGrantBinding } | undefined;
    for (const entry of records.values()) {
      if (constantTimeStringEquals(entry.tokenHash, presentedHash) && matched === undefined) {
        matched = entry;
      }
    }
    if (!matched) {
      return errorEnvelope(
        {
          code: "GRANT_INVALID",
          disposition: "policy_deny",
          message: "Grant token is unknown or invalid.",
          retry: "after-correction",
          recovery: "Provide a valid scoped grant token or request a new grant from the owner.",
        },
        { requestId, delivery: "not_started" },
      );
    }

    const presentation = validateGrantPresentation(matched.grant, options.manifest, now);
    if (!presentation.valid) {
      return errorEnvelope(
        {
          code: "GRANT_STALE_OR_REVOKED",
          disposition: presentation.driftReason === "grant_revoked" ? "policy_deny" : "stale",
          message: `Grant "${matched.grant.label}" is not active (${presentation.driftReason}).`,
          retry: "refresh",
          recovery: "Request a fresh grant bound to the current host session.",
          details: { grantId: matched.grant.grantId, reason: presentation.driftReason ?? "invalid" },
        },
        { requestId, delivery: "not_started" },
      );
    }

    const allowedLocations = matched.grant.scope.locations;
    if (allowedLocations && allowedLocations.length > 0) {
      if (!request.location || !allowedLocations.includes(request.location)) {
        return errorEnvelope(
          {
            code: "GRANT_LOCATION_DENIED",
            disposition: "policy_deny",
            message: `Grant "${matched.grant.label}" is not scoped to location "${request.location ?? "<none>"}".`,
            retry: "after-correction",
            recovery: "Target a location within the grant scope or request a new grant.",
          },
          { requestId, delivery: "not_started" },
        );
      }
    }

    return Object.freeze({
      ok: true as const,
      grant: presentation,
      presentation,
      ...(matched.derived?.binding ? { binding: matched.derived.binding } : {}),
    });
  }

  function authorizeGrant(request: AuthorizeGrantRequest): AuthorizeGrantResult {
    const requestId = request.requestId ?? createRequestId();
    const base = authenticateGrant({
      token: request.token,
      location: request.location,
      requestId,
    });
    if (!base.ok) return base;

    if (ownerOnly.has(request.interactionId)) {
      return errorEnvelope(
        {
          code: "OWNER_ONLY_INTERACTION",
          disposition: "policy_deny",
          message: `Interaction "${request.interactionId}" is owner-only and cannot be invoked via a grant.`,
          retry: "never",
          recovery: "Ask the owner to perform this operation directly.",
        },
        { requestId, delivery: "not_started" },
      );
    }

    // Ahead of the mode check so a request-only grant is told which mode to use.
    if (
      request.mode === "direct" &&
      confirmFirst.has(request.interactionId) &&
      base.grant.interactions.includes(request.interactionId)
    ) {
      return errorEnvelope(
        {
          code: "CONFIRMATION_REQUIRED",
          disposition: "policy_deny",
          message: `Interaction "${request.interactionId}" requires review and cannot be invoked directly via a grant.`,
          retry: "after-correction",
          recovery: 'Retry with mode: "request" so the owner can review the proposal.',
        },
        { requestId, delivery: "not_started" },
      );
    }

    if (
      !base.grant.interactions.includes(request.interactionId) ||
      !base.grant.modes.includes(request.mode)
    ) {
      return errorEnvelope(
        {
          code: "GRANT_SCOPE_DENIED",
          disposition: "policy_deny",
          message: `Grant "${base.grant.label}" does not permit ${request.interactionId} (${request.mode}).`,
          retry: "after-correction",
          recovery: "Choose a permitted interaction or request a grant covering this operation.",
        },
        { requestId, delivery: "not_started" },
      );
    }

    return base;
  }

  function revokeGrant(grantId: string): boolean {
    const entry = records.get(grantId);
    if (!entry || entry.grant.revokedAt !== undefined) return false;
    entry.derived?.revoke?.();
    entry.grant = Object.freeze({
      ...entry.grant,
      revokedAt: clock(),
    });
    return true;
  }

  function isGrantRevoked(grantId: string): boolean {
    const entry = records.get(grantId);
    return !entry || entry.grant.revokedAt !== undefined;
  }

  return Object.freeze({
    createGrant,
    authenticateGrant,
    authorizeGrant,
    revokeGrant,
    isGrantRevoked,
    getGrantPresentation(grantId: string) {
      const entry = records.get(grantId);
      return entry ? validateGrantPresentation(entry.grant, options.manifest, clock()) : undefined;
    },
    listGrants() {
      const now = clock();
      return Object.freeze(
        [...records.values()].map((entry) =>
          validateGrantPresentation(entry.grant, options.manifest, now),
        ),
      );
    },
  });
}

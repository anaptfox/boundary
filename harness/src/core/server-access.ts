import type { HandoffExecutable } from "@foxworth/boundary/handoff";
import type { HarnessAccess, HarnessAccessRequest, HarnessAccessResolver, HarnessOperation } from "./access";
import { jsonResponse, statusForEnvelope, unauthorizedResponse } from "./capabilities";
import { createDiscoveryCatalog, type DiscoveryCatalog, type DiscoveryCatalogOptions } from "./discovery";
import { errorEnvelope } from "./envelopes";
import type { AuthenticatedGrant } from "./grants";

export type HarnessCallerIdentity =
  | Readonly<{ kind: "owner"; principal: string }>
  | Readonly<{ kind: "scoped"; principal: string; authority?: string }>
  | Readonly<{ kind: "grant"; grant: AuthenticatedGrant }>
  | Readonly<{ kind: "anonymous" }>;

/** One request's settled access. Every route reads its Binding and operations from here. */
export type ResolvedAccess = Readonly<{
  ok: true;
  caller: HarnessCallerIdentity;
  binding: HandoffExecutable;
  /** Whether the access named its own Binding instead of inheriting the server's. */
  ownBinding: boolean;
  /** Every operation in the Binding, including those this caller may not use. */
  all: DiscoveryCatalog;
  /** The operations and modes this caller may use. */
  allowed: DiscoveryCatalog;
  /** Refuses one operation that this caller may not run, or returns null. */
  refuse(operation: HarnessOperation): Promise<Response | null>;
  /** Resolves access again and refuses if it is gone, changed or no longer covers the operation. */
  recheck(operation: HarnessOperation): Promise<Response | null>;
}>;

export type AccessControl = Readonly<{
  resolve(request: HarnessAccessRequest): Promise<ResolvedAccess | Readonly<{ ok: false; response: Response }>>;
}>;

export type AccessControlOptions = Readonly<{
  access: HarnessAccessResolver | readonly HarnessAccessResolver[];
  binding?: HandoffExecutable;
  discovery?: DiscoveryCatalogOptions;
}>;

function callerOf(access: HarnessAccess): HarnessCallerIdentity | undefined {
  if (access.kind === "grant") return Object.freeze({ kind: "grant", grant: access.grant });
  if (typeof access.principal !== "string" || !access.principal.trim()) return undefined;
  const principal = access.principal.trim();
  return access.kind === "owner"
    ? Object.freeze({ kind: "owner", principal })
    : Object.freeze({ kind: "scoped", principal, ...(access.authority === undefined ? {} : { authority: access.authority }) });
}

/** Everything that must still hold when access is checked again before dispatch. */
function stampOf(access: HarnessAccess, binding: HandoffExecutable): string {
  const { bindingDigest } = binding.manifest;
  return JSON.stringify(access.kind === "grant"
    ? [access.kind, access.grant.grantId, access.grant.snapshotDigest, bindingDigest]
    : [access.kind, access.principal, access.authority ?? null, bindingDigest]);
}

function ownerOnlyIds(catalog: DiscoveryCatalog): readonly string[] {
  return catalog.listAll({ includeOwnerOnly: true })
    .filter((entry) => entry.ownerOnly).map((entry) => entry.interactionId);
}

export function createAccessControl(options: AccessControlOptions): AccessControl {
  const resolvers: readonly HarnessAccessResolver[] = Array.isArray(options.access)
    ? [...options.access]
    : [options.access as HarnessAccessResolver];
  if (resolvers.length === 0 || !resolvers.every((resolver) => typeof resolver === "function")) {
    throw new TypeError("createHarnessServer requires an access resolver, or a non-empty list of them");
  }

  // Resolve owner-only names to IDs here: a caller's Binding can give the same operation another alias.
  const discovery: DiscoveryCatalogOptions = !options.binding || !options.discovery?.ownerOnly ? options.discovery ?? {} : {
    ...options.discovery,
    ownerOnly: [...options.discovery.ownerOnly, ...ownerOnlyIds(createDiscoveryCatalog(options.binding, options.discovery))],
  };
  const shared = new WeakMap<HandoffExecutable, DiscoveryCatalog>();
  const layered = new WeakMap<HandoffExecutable, WeakMap<DiscoveryCatalogOptions, DiscoveryCatalog>>();

  function catalogFor(binding: HandoffExecutable, own?: DiscoveryCatalogOptions): DiscoveryCatalog {
    let base = shared.get(binding);
    if (!base) shared.set(binding, base = createDiscoveryCatalog(binding, discovery));
    if (!own) return base;
    let catalogs = layered.get(binding);
    if (!catalogs) layered.set(binding, catalogs = new WeakMap());
    let catalog = catalogs.get(own);
    if (!catalog) {
      catalogs.set(own, catalog = createDiscoveryCatalog(binding, {
        ...discovery, ...own, ownerOnly: [...ownerOnlyIds(base), ...own.ownerOnly ?? []],
      }));
    }
    return catalog;
  }

  function hostFault(requestId: string) {
    return { ok: false as const, response: jsonResponse(errorEnvelope({
      code: "ACCESS_UNAVAILABLE", disposition: "fault", retry: "never",
      message: "The host could not determine this caller's access.",
    }, { requestId, delivery: "not_started" }), 500) };
  }

  async function settle(request: HarnessAccessRequest) {
    for (const resolver of resolvers) {
      const access = await resolver(request);
      if (!access) continue;
      if ("ok" in access) {
        return { ok: false as const, response: jsonResponse(access, statusForEnvelope(access)) };
      }
      if (access.kind !== "owner" && access.kind !== "scoped" && access.kind !== "grant") {
        throw new TypeError("Unknown access kind");
      }
      const caller = callerOf(access);
      if (!caller) continue;
      // A scoped caller never inherits the server's Binding: that would widen a host mistake.
      const binding = access.binding ?? (access.kind === "scoped" ? undefined : options.binding);
      if (!binding) throw new TypeError("Access has no Binding");
      const all = catalogFor(binding, access.discovery);
      const allowed = access.kind === "owner" ? all : all.narrow(access.kind === "grant"
        ? { interactions: access.grant.interactions, modes: access.grant.modes }
        : {});
      return { ok: true as const, access, caller, binding, all, allowed, stamp: stampOf(access, binding) };
    }
    return { ok: false as const, response: unauthorizedResponse(request.requestId) };
  }

  type Settled = Extract<Awaited<ReturnType<typeof settle>>, { ok: true }>;

  async function refuse(settled: Settled, operation: HarnessOperation, requestId: string): Promise<Response | null> {
    const { access, all, allowed } = settled;
    if (access.kind === "owner") return null;
    const known = all.describe(operation.interactionId, { includeOwnerOnly: true });
    if (access.kind === "grant") {
      const granted = access.grant.interactions.includes(operation.interactionId) &&
        access.grant.modes.includes(operation.mode);
      const denied = granted ? await access.authorize(operation) : errorEnvelope({
        code: "GRANT_SCOPE_DENIED", disposition: "policy_deny",
        message: "Operation outside grant scope.", retry: "after-correction",
      }, { requestId, delivery: "not_started" });
      if (denied) return jsonResponse(denied, statusForEnvelope(denied));
    }
    if (known?.ownerOnly) {
      return jsonResponse(errorEnvelope({
        code: "OWNER_ONLY_INTERACTION", disposition: "policy_deny", retry: "never",
        message: `Interaction "${operation.interactionId}" is owner-only.`,
      }, { requestId, delivery: "not_started" }), 403);
    }
    return allowed.describe(operation.interactionId)?.modes.includes(operation.mode)
      ? null
      : unauthorizedResponse(requestId);
  }

  return Object.freeze({
    async resolve(request) {
      const { requestId } = request;
      let settled: Awaited<ReturnType<typeof settle>>;
      try {
        settled = await settle(request);
      } catch {
        return hostFault(requestId);
      }
      if (!settled.ok) return settled;
      const first = settled;
      const guarded = async (check: () => Promise<Response | null>) => {
        try { return await check(); } catch { return hostFault(requestId).response; }
      };
      return Object.freeze({
        ok: true as const,
        caller: first.caller,
        binding: first.binding,
        ownBinding: first.access.binding !== undefined,
        all: first.all,
        allowed: first.allowed,
        refuse: (operation: HarnessOperation) => guarded(() => refuse(first, operation, requestId)),
        recheck: (operation: HarnessOperation) => guarded(async () => {
          const live = await settle(request);
          if (!live.ok) return live.response;
          if (live.stamp !== first.stamp) return unauthorizedResponse(requestId);
          return refuse(live, operation, requestId);
        }),
      });
    },
  });
}

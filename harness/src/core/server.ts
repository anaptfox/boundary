import {
  getHostFaultDiagnostic,
  type ProjectedInteractionHandle,
  type ProjectionBinding,
} from "@foxworth/boundary";
import {
  createCheckedHandoff,
  createHandoffDispatcher,
  createHandoffInvocation,
  executeHandoff,
  validateHandoffLimits,
  type CheckedHandoff,
  type HandoffDispatcher,
  type HandoffExecutable,
  type HandoffInvocation,
  type HandoffLimits,
  type HandoffOutcome,
} from "@foxworth/boundary/handoff";
import type { JsonValue } from "@foxworth/boundary/program";
import {
  bearerTokenFrom,
  capabilitiesHeaderName,
  expectedBindingDigestHeader,
  handleDiscoveryRequest,
  handleSurfaceRequest,
  isOriginAllowed,
  jsonResponse,
  locationHeaderName,
  negotiateCapabilities,
  normalizeBasePath,
  originForbiddenResponse,
  parseClientCapabilities,
  statusForEnvelope,
  unauthorizedResponse,
  type AllowedOrigins,
  type NegotiatedCapabilities,
  type ServerCapabilities,
} from "./capabilities";
import type { RevisionStore } from "./cas";
import { createHarnessClient, type HarnessClient, type HarnessClientOptions } from "./client";
import {
  createDiscoveryCatalog,
  truncateToolOutput,
  type DiscoveryCatalog,
  type DiscoveryCatalogOptions,
  type SpillFormat,
  type SpillSink,
} from "./discovery";
import {
  createRequestId,
  envelopeFromHandoffOutcome,
  errorEnvelope,
  okEnvelope,
  type HarnessEnvelope,
} from "./envelopes";
import { createObservationBus, type ObservationBus } from "./events";
import type { GrantAuthorizer } from "./grants";
import { createHookRunner, type HarnessHook } from "./hooks";
import type { ServerFetch } from "./message-port";
import {
  authenticateHarnessCaller,
  handleProtocolRequest,
  isTypedToolOutput,
  manifestSafeLimits,
  parseInvokeBody,
  selectMode,
  type HarnessCallerIdentity,
} from "./server-helpers";
import type { HarnessOwnerAccess } from "./owner";

export type { HarnessCallerIdentity };

export type HarnessRequestContext = Readonly<{
  request: Request;
  requestId: string;
  location?: string;
  caller: HarnessCallerIdentity;
  capabilities: NegotiatedCapabilities;
}>;

export type CreateHarnessServerOptions<
  Context = unknown,
  SurfaceState = unknown,
  Handles extends Readonly<Record<string, ProjectedInteractionHandle>> = any,
> = Readonly<{
  app: string;
  version: string;
  protocolVersion?: number;
  binding: ProjectionBinding<Handles, Context>;
  /** Resolve the Boundary invocation context from the authenticated harness request. */
  context(info: HarnessRequestContext): Context | Promise<Context>;
  /** Explicit owner authentication, or an explicit trusted-local embedding choice. */
  owner: HarnessOwnerAccess;
  /**
   * Browser `Origin` allow-list. Requests carrying a browser `Origin` header
   * are rejected with 403 on all non-`/health` routes unless explicitly permitted.
   */
  allowedOrigins?: AllowedOrigins;
  /** Validate/normalize per-request `x-<app>-directory` location header. */
  resolveLocation?: (rawLocation: string | null, request: Request) => string | undefined | Promise<string | undefined>;
  /** Base path prefix (default ""). */
  basePath?: string;
  /** Optional progressive discovery configuration. */
  discovery?: DiscoveryCatalogOptions;
  /** Optional scoped grant authorizer/registry for bearer tokens. */
  grants?: GrantAuthorizer;
  /** Optional observation bus (auto-created if omitted). */
  observations?: ObservationBus;
  /** Optional fail-open lifecycle hooks. */
  hooks?: readonly HarnessHook[];
  /** Optional CAS live surface store exposed at `/surface/state` and `/surface/wait`. */
  surface?: RevisionStore<SurfaceState>;
  /** Optional server-declared capabilities. */
  capabilities?: Partial<ServerCapabilities>;
  /** Optional spill sink for oversized TypedToolOutput payloads. */
  spillSink?: SpillSink;
  /** Default byte budget when truncating TypedToolOutput payloads (optional). */
  defaultMaxInlineBytes?: number;
  /**
   * Bounds on untrusted `/invoke` and `/protocol` payloads. The host's own
   * Binding manifest is never held to less than the Boundary defaults.
   */
  handoffLimits?: Partial<HandoffLimits>;
  /**
   * Host-only, fail-open observer for `/invoke` faults. The diagnostic may carry
   * native errors and is `undefined` when Boundary recorded none. Never send it
   * to callers.
   */
  onHostFaultDiagnostic?: (diagnostic: unknown, info: HarnessRequestContext) => void;
  /** Optional extra custom fetch routes checked before 404 (receives resolved owner/grant/anonymous caller). */
  routes?: (request: Request, info: HarnessRequestContext) => Response | null | Promise<Response | null>;
}>;

export type HarnessHealth = Readonly<{
  ok: true;
  app: string;
  version: string;
  protocolVersion: number;
  epoch: string;
  revision: number;
  bindingDigest: string;
  capabilities: ServerCapabilities;
}>;

export type HarnessServer<SurfaceState = unknown> = Readonly<{
  readonly app: string;
  readonly version: string;
  readonly protocolVersion: number;
  readonly locationHeader: string;
  readonly capabilitiesHeader: string;
  readonly discovery: DiscoveryCatalog;
  readonly observations: ObservationBus;
  readonly surface?: RevisionStore<SurfaceState>;
  readonly fetch: ServerFetch;
  health(): HarnessHealth;
  /** Create a zero-port in-process `HarnessClient` bound directly to this server's `fetch`. */
  createClient(options?: Omit<HarnessClientOptions, "app" | "fetch">): HarnessClient;
}>;

/**
 * Compile one Boundary Binding + discovery + grants + observations + hooks into
 * a single portable `ServerFetch` `(req: Request) => Promise<Response>` that
 * powers both embedded zero-port SDK/tests and warm local daemons.
 */
export function createHarnessServer<
  Context = unknown,
  SurfaceState = unknown,
  Handles extends Readonly<Record<string, ProjectedInteractionHandle>> = any,
>(
  options: CreateHarnessServerOptions<Context, SurfaceState, Handles>,
): HarnessServer<SurfaceState> {
  if (!options.app.trim() || !options.version.trim()) {
    throw new TypeError("createHarnessServer requires non-empty app and version");
  }
  const protocolVersion = options.protocolVersion ?? 1;
  const basePath = normalizeBasePath(options.basePath);
  const locHeader = locationHeaderName(options.app);
  const capHeader = capabilitiesHeaderName(options.app);
  const observations = options.observations ?? createObservationBus();
  const discovery = createDiscoveryCatalog(options.binding, options.discovery);
  const hookRunner = createHookRunner(options.hooks);
  const serverCaps: ServerCapabilities = Object.freeze({
    streaming: options.capabilities?.streaming ?? true,
    multimodal: options.capabilities?.multimodal ?? true,
    discovery: options.capabilities?.discovery ?? true,
    protocol: options.capabilities?.protocol ?? true,
    surface: options.surface !== undefined,
    ...(options.capabilities?.extra ? { extra: options.capabilities.extra } : {}),
  });

  const handoffLimits = options.handoffLimits === undefined
    ? undefined
    : validateHandoffLimits(options.handoffLimits);
  const hostLimits = handoffLimits && manifestSafeLimits(handoffLimits);
  const primaryHandoffPromise = createCheckedHandoff<Context>(options.binding, { limits: hostLimits });
  const grantHandoffs = new WeakMap<HandoffExecutable, Promise<CheckedHandoff<Context>>>();
  const protocolDispatchers = new WeakMap<HandoffExecutable, HandoffDispatcher<Context>>();
  const protocolMountPath = `${basePath}/protocol`;

  function protocolDispatcherFor(binding: HandoffExecutable): HandoffDispatcher<Context> {
    let dispatcher = protocolDispatchers.get(binding);
    if (!dispatcher) {
      dispatcher = createHandoffDispatcher<Context>(binding, { limits: handoffLimits });
      protocolDispatchers.set(binding, dispatcher);
    }
    return dispatcher;
  }

  async function resolveLocationFor(request: Request, url?: URL): Promise<string | undefined> {
    const rawLocation = request.headers.get(locHeader) ?? url?.searchParams.get("location") ?? null;
    return options.resolveLocation
      ? await options.resolveLocation(rawLocation, request)
      : rawLocation?.trim() || undefined;
  }

  async function resolveRequestContext(
    request: Request,
    caller: HarnessCallerIdentity,
    overrideRequestId?: string,
    resolvedLocation?: string,
  ): Promise<HarnessRequestContext> {
    const requestId =
      overrideRequestId ??
      request.headers.get("x-request-id")?.trim() ??
      createRequestId();
    const location =
      resolvedLocation !== undefined ? resolvedLocation : await resolveLocationFor(request);
    const clientCaps = parseClientCapabilities(request.headers, capHeader);
    const capabilities = negotiateCapabilities(
      serverCaps,
      clientCaps,
      options.defaultMaxInlineBytes,
    );
    return Object.freeze({
      request,
      requestId,
      ...(location === undefined ? {} : { location }),
      caller,
      capabilities,
    });
  }

  const authenticateCaller = (
    request: Request,
    location: string | undefined,
    requestId: string,
  ) =>
    authenticateHarnessCaller(request, {
      owner: options.owner,
      grants: options.grants,
      location,
      requestId,
    });

  function health(): HarnessHealth {
    return Object.freeze({
      ok: true as const,
      app: options.app,
      version: options.version,
      protocolVersion,
      epoch: observations.epoch,
      revision: observations.revision,
      bindingDigest: options.binding.manifest.bindingDigest,
      capabilities: serverCaps,
    });
  }

  /**
   * Boundary attaches fault diagnostics to the Binding's raw outcome, never to
   * the portable `HandoffOutcome`, so observing them means holding that outcome.
   */
  async function dispatchObserved(
    binding: HandoffExecutable,
    handoff: CheckedHandoff<Context>,
    invocation: HandoffInvocation,
    hostContext: Context,
    info: HarnessRequestContext,
  ): Promise<HandoffOutcome> {
    const observer = options.onHostFaultDiagnostic;
    if (!observer) return handoff.invoke(invocation, hostContext);
    let raw: unknown;
    // Prototype delegation keeps the live manifest, resolve, and seam-miss hook.
    const recording: HandoffExecutable = Object.create(binding, {
      invoke: {
        value: async (...args: unknown[]) => {
          const outcome = await binding.invoke(...args);
          raw = outcome;
          return outcome;
        },
      },
    });
    const outcome = await executeHandoff(recording, invocation, hostContext, hostLimits);
    if (outcome.result.kind === "fault") {
      try {
        const observed: unknown = observer(getHostFaultDiagnostic(raw), info);
        void Promise.resolve(observed).catch(() => {});
      } catch {
        // A diagnostic observer can never change the caller's outcome.
      }
    }
    return outcome;
  }

  async function handleInvoke(request: Request): Promise<Response> {
    const parsedBody = await parseInvokeBody(request, handoffLimits);
    if (!parsedBody.ok) return parsedBody.response;
    const { requestId, opName, mode: supplied, spillFormat } = parsedBody.body;
    const detail = discovery.describe(opName, { includeOwnerOnly: true });

    if (!opName || !detail) {
      return jsonResponse(
        errorEnvelope(
          {
            code: "OPERATION_NOT_FOUND",
            disposition: "validation",
            message: `Unknown operation "${opName}".`,
            retry: "after-correction",
            recovery: "Use GET /discovery or search to list available operations.",
          },
          { requestId, delivery: "not_started" },
        ),
        404,
      );
    }

    const location = await resolveLocationFor(request);
    const token = bearerTokenFrom(request);
    const auth = await authenticateCaller(request, location, requestId);
    if (!auth.ok) return auth.response;
    const caller = auth.caller;
    const grant = caller.kind === "grant" ? caller.grant : undefined;
    if (grant && (!grant.interactions.includes(detail.interactionId) ||
        (supplied !== undefined && !grant.modes.includes(supplied)))) {
      return jsonResponse(errorEnvelope({
        code: "GRANT_SCOPE_DENIED", disposition: "policy_deny",
        message: "Operation outside grant scope.", retry: "after-correction",
      }, { requestId, delivery: "not_started" }), 403);
    }
    const selected = selectMode(
      grant ? detail.modes.filter((mode) => grant.modes.includes(mode)) : detail.modes,
      supplied, requestId,
    );
    if (!selected.ok) return jsonResponse(selected, statusForEnvelope(selected));
    const { mode } = selected;
    const authorize = async () => {
      if (!grant || !token || !options.grants) return;
      return options.grants.authorizeGrant({
        token, interactionId: detail.interactionId, mode, location, requestId,
      });
    };
    const authorized = await authorize();
    if (authorized && !authorized.ok) return jsonResponse(authorized, statusForEnvelope(authorized));
    const targetBinding = authorized?.binding ?? auth.binding ?? options.binding;

    if (detail.ownerOnly && caller.kind !== "owner") {
      const denied = errorEnvelope(
        {
          code: "OWNER_ONLY_INTERACTION",
          disposition: "policy_deny",
          message: `Interaction "${detail.interactionId}" is owner-only and cannot be invoked via a grant.`,
          retry: "never",
        },
        { requestId, delivery: "not_started" },
      );
      return jsonResponse(denied, statusForEnvelope(denied));
    }

    if (request.headers.has(expectedBindingDigestHeader)) {
      const expectedBindingDigest = request.headers.get(expectedBindingDigestHeader)?.trim();
      if (expectedBindingDigest !== options.binding.manifest.bindingDigest) {
        return jsonResponse(
          errorEnvelope(
            {
              code: "BINDING_DIGEST_MISMATCH",
              disposition: "stale",
              message: "The live binding digest differs from the pinned digest.",
              retry: "refresh",
              recovery: "Refresh the pinned bindingDigest after inspecting the updated Binding manifest.",
            },
            { requestId, delivery: "not_started" },
          ),
          409,
          { "x-request-id": requestId },
        );
      }
    }

    const reqCtx = await resolveRequestContext(request, caller, requestId, location);
    const input = detail.inputArity === 0 ? null : ((parsedBody.body.input ?? null) as JsonValue);
    const beforeWarnings = await hookRunner.runBefore({
      operation: detail.interactionId,
      requestId,
      location: reqCtx.location,
      input,
    });

    let envelope: HarnessEnvelope<JsonValue>;
    let dispatched = false;
    try {
      let handoff: CheckedHandoff<Context>;
      if (targetBinding === options.binding) {
        handoff = await primaryHandoffPromise;
      } else {
        let cached = grantHandoffs.get(targetBinding);
        if (!cached) {
          cached = createCheckedHandoff<Context>(targetBinding, { limits: hostLimits });
          grantHandoffs.set(targetBinding, cached);
        }
        handoff = await cached;
      }
      const invocation = await createHandoffInvocation(
        handoff.manifest,
        detail.interactionId,
        mode,
        input,
        hostLimits,
      );
      const hostContext = await options.context(reqCtx);
      if (grant) {
        const live = await authorize();
        if (live && !live.ok) return jsonResponse(live, statusForEnvelope(live));
        if (!live || live.grant.grantId !== grant.grantId ||
            live.grant.snapshotDigest !== grant.snapshotDigest ||
            live.binding?.manifest.bindingDigest !== authorized?.binding?.manifest.bindingDigest) {
          return unauthorizedResponse(requestId);
        }
      }
      request.signal.throwIfAborted();
      dispatched = true;
      const outcome = await dispatchObserved(targetBinding, handoff, invocation, hostContext, reqCtx);
      envelope = envelopeFromHandoffOutcome(outcome, { requestId, warnings: beforeWarnings });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const thrown = (error as { code?: unknown } | null | undefined)?.code;
      const code = thrown === "DUPLICATE_BOUNDARY_INSTANCE" || thrown === "FORGED_DEFINITION"
        ? thrown
        : "HARNESS_INVOCATION_FAILED";
      envelope = errorEnvelope(
        { code, disposition: "fault", message, retry: "never" },
        { requestId, delivery: dispatched ? "unknown" : "not_started", warnings: beforeWarnings },
      );
    }

    if (
      envelope.ok &&
      reqCtx.capabilities.maxInlineBytes !== undefined &&
      isTypedToolOutput(envelope.value)
    ) {
      const original = envelope.value;
      const maxBytes = reqCtx.capabilities.maxInlineBytes;
      const truncated = await truncateToolOutput(original, {
        maxBytes,
        format: (spillFormat ?? "json") as SpillFormat,
        sink: options.spillSink,
      }).catch(() => undefined);
      const projected = truncated ?? await truncateToolOutput(original, { maxBytes }).catch(() => original);
      envelope = okEnvelope(projected as unknown as JsonValue, {
        requestId: envelope.requestId,
        delivery: envelope.delivery,
        warnings: truncated ? envelope.warnings : [...(envelope.warnings ?? []),
          { code: "SPILL_FAILED", message: "Output could not be spilled. Delivery is unchanged." }],
      });
    }

    const afterWarnings = await hookRunner.runAfter({
      operation: detail.interactionId,
      requestId,
      location: reqCtx.location,
      input,
      envelope,
    });
    if (afterWarnings.length > 0) {
      envelope = Object.freeze({
        ...envelope,
        warnings: Object.freeze([...(envelope.warnings ?? []), ...afterWarnings]),
      });
    }

    return jsonResponse(envelope, statusForEnvelope(envelope), { "x-request-id": requestId });
  }

  const serverFetch: ServerFetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (basePath && pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
      return jsonResponse(
        errorEnvelope({ code: "ROUTE_NOT_FOUND", disposition: "validation", message: "Route not found." }),
        404,
      );
    }
    const localPath = basePath ? pathname.slice(basePath.length) || "/" : pathname;

    // Keep `/health` lightweight for `probeServiceHealth`.
    if (request.method === "GET" && localPath === "/health") {
      return jsonResponse(health(), 200);
    }

    const requestId = request.headers.get("x-request-id")?.trim() || createRequestId();
    if (!isOriginAllowed(request, options.allowedOrigins)) {
      return originForbiddenResponse(request.headers.get("origin") ?? "", requestId);
    }

    if (localPath === "/protocol" || localPath.startsWith("/protocol/")) {
      const location = await resolveLocationFor(request, url);
      const auth = await authenticateCaller(request, location, requestId);
      if (!auth.ok) return auth.response;
      if (auth.caller.kind === "grant" && !auth.binding) {
        return jsonResponse(
          errorEnvelope(
            {
              code: "GRANT_PROTOCOL_REQUIRES_BINDING",
              disposition: "policy_deny",
              message: "Grant access to /protocol requires a narrowed ProjectionBinding via deriveBinding.",
              retry: "never",
            },
            { requestId, delivery: "not_started" },
          ),
          403,
        );
      }
      const { caller } = auth;
      const binding = caller.kind === "grant" && auth.binding ? auth.binding : options.binding;
      return handleProtocolRequest(request, {
        dispatcher: protocolDispatcherFor(binding),
        path: protocolMountPath,
        limits: handoffLimits,
        context: async () => options.context(await resolveRequestContext(request, caller)),
      });
    }

    if (request.method === "GET" && localPath === "/events") {
      const location = await resolveLocationFor(request, url);
      const auth = await authenticateCaller(request, location, requestId);
      if (!auth.ok) return auth.response;
      return observations.createSseResponse(request, { location });
    }

    if (request.method === "GET" && (localPath === "/discovery" || localPath.startsWith("/discovery/"))) {
      const location = await resolveLocationFor(request, url);
      const auth = await authenticateCaller(request, location, requestId);
      if (!auth.ok) return auth.response;
      const includeOwnerOnly =
        auth.caller.kind === "owner" && url.searchParams.get("includeOwnerOnly") === "true";
      const scopedDiscovery =
        auth.caller.kind === "grant"
          ? discovery.narrow({
              interactions: auth.caller.grant.interactions,
              modes: auth.caller.grant.modes,
            })
          : discovery;
      const response = handleDiscoveryRequest(localPath, url, scopedDiscovery, includeOwnerOnly);
      if (response) return response;
    }

    if (request.method === "POST" && localPath === "/invoke") {
      return handleInvoke(request);
    }

    if (options.surface && (localPath === "/surface/state" || localPath === "/surface/wait")) {
      const location = await resolveLocationFor(request, url);
      const auth = await authenticateCaller(request, location, requestId);
      if (!auth.ok) return auth.response;
      const handled = await handleSurfaceRequest(request, localPath, options.surface, requestId);
      if (handled) return handled;
    }

    if (options.routes) {
      const location = await resolveLocationFor(request, url);
      const auth = await authenticateCaller(request, location, requestId);
      const caller: HarnessCallerIdentity = auth.ok
        ? auth.caller
        : Object.freeze({ kind: "anonymous" as const });
      const info = await resolveRequestContext(request, caller, requestId, location);
      const handled = await options.routes(request, info);
      if (handled) return handled;
    }

    return jsonResponse(
      errorEnvelope({
        code: "ROUTE_NOT_FOUND",
        disposition: "validation",
        message: `No harness route matched ${request.method} ${localPath}.`,
      }),
      404,
    );
  };

  return Object.freeze({
    app: options.app,
    version: options.version,
    protocolVersion,
    locationHeader: locHeader,
    capabilitiesHeader: capHeader,
    discovery,
    observations,
    ...(options.surface === undefined ? {} : { surface: options.surface }),
    fetch: serverFetch,
    health,
    createClient(clientOptions = {}) {
      return createHarnessClient({
        app: options.app,
        fetch: serverFetch,
        ...clientOptions,
      });
    },
  });
}

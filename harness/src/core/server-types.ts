import type { ProjectedInteractionHandle, ProjectionBinding } from "@foxworth/boundary";
import type { HandoffLimits } from "@foxworth/boundary/handoff";
import type { AllowedOrigins, NegotiatedCapabilities, ServerCapabilities } from "./capabilities";
import type { RevisionStore } from "./cas";
import type { HarnessClient, HarnessClientOptions } from "./client";
import type { DiscoveryCatalog, DiscoveryCatalogOptions, SpillSink } from "./discovery";
import type { OutcomeEnvelopeOptions } from "./envelopes";
import type { ObservationBus } from "./events";
import type { GrantAuthorizer } from "./grants";
import type { HarnessHook } from "./hooks";
import type { ServerFetch } from "./message-port";
import type { HarnessOwnerAccess } from "./owner";
import type { HarnessCallerIdentity } from "./server-helpers";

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
  /** Present an operation's declared errors in the host's own terms on `/invoke` and MCP. */
  mapDeclaredError?: OutcomeEnvelopeOptions["mapDeclaredError"];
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

import {
  createMcpHandler as createMcpHttpHandler,
  fromJsonSchema,
  McpServer,
  type McpHttpHandler,
  type McpServerOptions,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { selectMode } from "../core/server-helpers";
import { AdapterError } from "@foxworth/boundary/handoff";
import {
  createHarnessClient,
  createRequestId,
  errorEnvelope,
  fetchRemoteDiscoveryCatalog,
  HarnessInvocationError,
  type ClientCapabilities,
  type DiscoveryCatalog,
  type HarnessClient,
  type HarnessEnvelope,
  type HarnessInvokeOptions,
  type HarnessServer,
  type ServerFetch,
  type SpillFormat,
  type SpillSink,
} from "../core/index";
import type { InteractionMode, JsonValue } from "@foxworth/boundary/program";
import {
  detachedSchema,
  envelopeToMcpResult,
  inputSchemaForDetail,
  sanitizeToolName,
  validateResultBudget,
} from "./harness-format";
import type { BoundaryMcpHttpOptions } from "./binding";

export type HarnessMcpMetaToolNames = Readonly<{
  search?: string;
  describe?: string;
  invoke?: string;
}>;

export type HarnessMcpSource =
  | Readonly<{
      server: HarnessServer<any>;
      app?: never;
      fetch?: never;
      baseUrl?: string;
      discovery?: DiscoveryCatalog;
    }>
  | Readonly<{
      server?: never;
      app: string;
      fetch: ServerFetch;
      baseUrl?: string;
      /**
       * Optional pre-built catalog. When omitted, `createHarnessMcpServer`
       * authenticates against `GET /discovery` and `GET /discovery/:name`
       * via `fetchRemoteDiscoveryCatalog` and fails closed if auth fails.
       */
      discovery?: DiscoveryCatalog;
    }>;

export type CreateHarnessMcpServerOptions = HarnessMcpSource &
  Readonly<{
    name: string;
    version: string;
    /** Optional bearer grant token or owner auth header forwarded to ServerFetch. */
    token?: string;
    headers?: HeadersInit;
    location?: string;
    /** Dynamic per-call location/token/headers override (e.g. from MCP HTTP request). */
    resolveCallOptions?: (extra: ServerContext) =>
      | Readonly<{ location?: string; token?: string; headers?: HeadersInit }>
      | Promise<Readonly<{ location?: string; token?: string; headers?: HeadersInit }>>;
    /** Capabilities advertised by this MCP surface (defaults to `{ multimodal: true }`). */
    capabilities?: ClientCapabilities;
    /** Add progressive search/describe/invoke tools (disabled by default). */
    progressive?: boolean;
    /** Prefix for progressive meta-tools (`<prefix>_search`, `<prefix>_describe`, `<prefix>_invoke`). */
    metaPrefix?: string;
    /** Explicit names for progressive meta-tools; requires `progressive: true`. */
    metaTools?: HarnessMcpMetaToolNames;
    /** Optional max byte budget for modelOutput before spilling/truncating. */
    maxInlineBytes?: number;
    /** Maximum UTF-8 bytes of the whole JSON-serialized tool result, including structured content. */
    maxResultBytes?: number;
    /** Optional spill sink for oversized outputs. */
    spillSink?: SpillSink;
    /** Default spill format hint (default `"json"`). */
    spillFormat?: SpillFormat;
    /** Bound server-side input validation work without changing authority. */
    maxToolInputElements?: McpServerOptions["maxToolInputElements"];
  }>;

/**
 * Create a modern MCP (protocol `2026-07-28`) server over a Boundary Harness.
 * Exposes known `core` operations directly. Progressive `search`, `describe`,
 * and `invoke` tools are opt-in with `progressive: true`.
 */
export async function createHarnessMcpServer(
  options: CreateHarnessMcpServerOptions,
): Promise<McpServer> {
  if (!options.name.trim() || !options.version.trim()) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createHarnessMcpServer.identity",
      "name and version must be explicit non-empty values",
    );
  }

  validateResultBudget(options.maxResultBytes);
  const format = (envelope: HarnessEnvelope<JsonValue>) => envelopeToMcpResult(envelope, {
    maxResultBytes: options.maxResultBytes, spillSink: options.spillSink,
  });
  const app = options.server ? options.server.app : options.app;
  const serverFetch = options.server ? options.server.fetch : options.fetch;
  if (!app || !serverFetch) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createHarnessMcpServer.source",
      "createHarnessMcpServer requires either `server` or `{ app, fetch }`",
    );
  }
  const useLocalDiscovery =
    options.discovery === undefined &&
    options.server !== undefined &&
    options.token === undefined &&
    options.headers === undefined;
  const discovery =
    options.discovery ??
    (useLocalDiscovery
      ? options.server!.discovery
      : await fetchRemoteDiscoveryCatalog({
          app,
          fetch: serverFetch,
          includeAll: false,
          baseUrl: options.baseUrl,
          location: options.location,
          token: options.token,
          headers: options.headers,
        }));

  const capabilities: ClientCapabilities = Object.freeze({
    multimodal: true,
    ...(options.maxInlineBytes !== undefined && options.spillSink === undefined
      ? { maxInlineBytes: options.maxInlineBytes }
      : {}),
    ...options.capabilities,
  });

  let stableClient: HarnessClient | undefined;
  async function clientFor(extra: ServerContext): Promise<HarnessClient> {
    if (stableClient) return stableClient;
    const dynamic = options.resolveCallOptions
      ? await options.resolveCallOptions(extra)
      : undefined;
    const client = createHarnessClient({
      app,
      fetch: serverFetch,
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(dynamic?.location ?? options.location
        ? { location: dynamic?.location ?? options.location }
        : {}),
      ...(dynamic?.token ?? options.token
        ? { token: dynamic?.token ?? options.token }
        : {}),
      ...(dynamic?.headers ?? options.headers
        ? { headers: dynamic?.headers ?? options.headers }
        : {}),
      expectedBindingDigest: discovery.bindingDigest,
      capabilities,
    });
    if (!options.resolveCallOptions) stableClient = client;
    return client;
  }

  async function invokeOperation(
    extra: ServerContext,
    operation: string,
    input: JsonValue | undefined,
    invokeOptions: HarnessInvokeOptions,
    resolvedClient?: HarnessClient,
  ) {
    const client = resolvedClient ?? await clientFor(extra);
    const envelope = await client.invoke(operation, input, {
      ...invokeOptions,
      signal: extra.mcpReq.signal,
    }).catch((error: unknown) => {
      if (error instanceof HarnessInvocationError) return error.envelope;
      throw error;
    });
    return envelopeToMcpResult(envelope, options);
  }

  const server = new McpServer(
    { name: options.name, version: options.version },
    {
      supportedProtocolVersions: ["2026-07-28"],
      ...(options.maxToolInputElements === undefined
        ? {}
        : { maxToolInputElements: options.maxToolInputElements }),
    },
  );

  const registeredNames = new Set<string>();
  const coreSummaries = discovery.listCore();

  for (const summary of coreSummaries) {
    if (summary.ownerOnly) continue;
    const detail = discovery.describe(summary.interactionId);
    if (!detail || detail.ownerOnly || detail.modes.length === 0) continue;

    const modes = [...detail.modes].sort((left, right) =>
      left === right ? 0 : left === "direct" ? -1 : 1,
    );
    for (const mode of modes) {
      const toolName = sanitizeToolName(
        modes.length === 1 ? detail.name : `${detail.name}_${mode}`,
      );
      if (registeredNames.has(toolName)) {
        throw new AdapterError(
          "DUPLICATE_DECLARATION",
          `createHarnessMcpServer.${toolName}`,
          `duplicate MCP tool name: ${toolName}`,
        );
      }
      registeredNames.add(toolName);

      server.registerTool(
        toolName,
        {
          title: modes.length === 1 ? detail.summary : `${detail.summary} (${mode})`,
          description: detail.description || detail.summary,
          annotations: { readOnlyHint: detail.readOnly },
          inputSchema: fromJsonSchema<Record<string, unknown>>(
            detachedSchema(inputSchemaForDetail(detail)),
          ),
        },
        (input, extra) =>
          invokeOperation(
            extra,
            detail.interactionId,
            detail.inputArity === 0 ? undefined : (input as unknown as JsonValue),
            { mode, requestId: createRequestId("mcp") },
          ),
      );
    }
  }

  if (options.metaTools && !options.progressive) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createHarnessMcpServer.progressive",
      "metaTools names require `progressive: true`",
    );
  }

  if (options.progressive === true) {
    const prefix = options.metaPrefix ?? "harness";
    const searchName = sanitizeToolName(options.metaTools?.search ?? `${prefix}_search`);
    const describeName = sanitizeToolName(options.metaTools?.describe ?? `${prefix}_describe`);
    const invokeName = sanitizeToolName(options.metaTools?.invoke ?? `${prefix}_invoke`);

    for (const metaName of [searchName, describeName, invokeName]) {
      if (registeredNames.has(metaName)) {
        throw new AdapterError(
          "DUPLICATE_DECLARATION",
          `createHarnessMcpServer.${metaName}`,
          `progressive meta-tool name collides with registered tool: ${metaName}`,
        );
      }
      registeredNames.add(metaName);
    }

    server.registerTool(
      searchName,
      {
        title: "Search available operations",
        description:
          "Search the full non-owner operation catalog by keyword, tag, or read-only filter before describing or invoking non-core operations.",
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema<Record<string, unknown>>({
          type: "object",
          properties: {
            query: { type: "string" },
            tag: { type: "string" },
            readOnly: { type: "boolean" },
            limit: { type: "number" },
          },
          required: ["query"],
          additionalProperties: false,
        }),
      },
      async (input, extra) => {
        const client = await clientFor(extra);
        const args = input as {
          query: string;
          tag?: string;
          readOnly?: boolean;
          limit?: number;
        };
        const envelope = await client.search(args.query, {
          tag: args.tag,
          readOnly: args.readOnly,
          limit: args.limit,
          signal: extra.mcpReq.signal,
        });
        if (envelope.ok && envelope.value.bindingDigest !== discovery.bindingDigest) {
          return format(errorEnvelope({
            code: "DISCOVERY_MISMATCH", disposition: "stale", retry: "refresh",
            message: "Search returned a different binding.",
          }, { requestId: envelope.requestId, delivery: "not_started" }));
        }
        return format(envelope as unknown as HarnessEnvelope<JsonValue>);
      },
    );

    server.registerTool(
      describeName,
      {
        title: "Describe one operation contract",
        description:
          "Fetch full input/output schemas, reads/changes footprints, and modes for a discovered operation.",
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema<Record<string, unknown>>({
          type: "object",
          properties: {
            operation: { type: "string" },
          },
          required: ["operation"],
          additionalProperties: false,
        }),
      },
      async (input, extra) => {
        const client = await clientFor(extra);
        const args = input as { operation: string };
        const envelope = await client.describe(args.operation, { signal: extra.mcpReq.signal });
        return format(envelope as unknown as HarnessEnvelope<JsonValue>);
      },
    );

    server.registerTool(
      invokeName,
      {
        title: "Invoke a discovered operation",
        description:
          "Invoke any non-owner-only operation discovered via search/describe using its full Boundary schema.",
        annotations: { readOnlyHint: false },
        inputSchema: fromJsonSchema<Record<string, unknown>>({
          type: "object",
          properties: {
            operation: { type: "string" },
            input: {},
            mode: { type: "string", enum: ["direct", "request"] },
            requestId: { type: "string" },
          },
          required: ["operation"],
          additionalProperties: false,
        }),
      },
      async (input, extra) => {
        const args = input as {
          operation: string;
          input?: JsonValue;
          mode?: InteractionMode;
          requestId?: string;
        };
        if (options.maxResultBytes !== undefined && args.requestId &&
            new TextEncoder().encode(JSON.stringify(args.requestId)).length > 192) {
          return format(errorEnvelope({
            code: "INVALID_REQUEST_ID", disposition: "validation",
            message: "Use a request ID of at most 192 encoded bytes.", retry: "after-correction",
          }, { delivery: "not_started" }));
        }
        if (discovery.isOwnerOnly(args.operation)) {
          const denied = errorEnvelope(
            {
              code: "OWNER_ONLY_INTERACTION",
              disposition: "policy_deny",
              message: `Operation "${args.operation}" is owner-only and cannot be invoked over MCP.`,
              retry: "never",
              recovery: "Ask the local owner to run this operation directly.",
            },
            { requestId: args.requestId ?? createRequestId("mcp"), delivery: "not_started" },
          );
          return format(denied);
        }
        let detail = discovery.describe(args.operation);
        const requestId = args.requestId?.trim() || createRequestId("mcp");
        const client = await clientFor(extra);
        // Load non-core details under this call's credentials. Do not cache live grants.
        if (options.discovery === undefined && ((!detail && !useLocalDiscovery) || options.resolveCallOptions)) {
          const live = await client.describe(args.operation, { signal: extra.mcpReq.signal });
          if (!live.ok) return format({ ...live, requestId });
          detail = live.value;
        }
        if (!detail || detail.ownerOnly) {
          return format(errorEnvelope({
            code: "OPERATION_NOT_FOUND", disposition: "validation",
            message: "Unknown operation.", retry: "after-correction",
          }, { requestId, delivery: "not_started" }));
        }
        const selected = selectMode(detail.modes, args.mode, requestId);
        if (!selected.ok) return format(selected);
        return invokeOperation(extra, detail.interactionId, args.input, {
          mode: selected.mode, requestId,
        }, client);
      },
    );
  }

  return server;
}

/** HTTP handler mounting `createHarnessMcpServer` on protocol `2026-07-28` (legacy rejected). */
export function createHarnessMcpHandler(
  options: CreateHarnessMcpServerOptions,
  handlerOptions?: BoundaryMcpHttpOptions,
): McpHttpHandler {
  return createMcpHttpHandler(() => createHarnessMcpServer(options), {
    ...handlerOptions,
    legacy: "reject",
  });
}

import type {
  ProjectionBinding,
  ProjectionBindingManifest,
} from "@foxworth/boundary";
import {
  AdapterError,
  createHandoffDispatcher,
  DEFAULT_HANDOFF_LIMITS,
  guardRawWireBytes,
  HandoffError,
  httpStatusForRejectionCode,
  isConflictRejectionCode,
  statusForRemoteResult,
  validateHandoffLimits,
  type HandoffInvocation,
  type HandoffLimits,
  type HandoffOutcome,
  type HandoffRejection,
  type HandoffTarget,
} from "@foxworth/boundary/handoff";
import type {
  ClientInspectOptions,
  ClientInspectResult,
  ClientInvokeFraming,
  ClientTransport,
} from "@foxworth/boundary/client";
import type { HttpHandler } from "./handler";
import { responseJson } from "./response-json";

export type ProgramHandshake = ProjectionBindingManifest;

export type CreateProtocolHandlerOptions<Context> = Readonly<{
  binding: HandoffTarget<ProjectionBinding<any, Context>>;
  context(request: Request): Context | Promise<Context>;
  path: string;
  limits?: Partial<HandoffLimits>;
}>;

function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...Object.fromEntries(new Headers(headers).entries()),
    },
  });
}

function protocolPath(path: string): string {
  if (!path.startsWith("/") || path.includes("?") || path.includes("#")) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createProtocolHandler.path",
      "protocol path must be an absolute pathname",
    );
  }
  const normalized = path.length > 1 ? path.replace(/\/+$/u, "") : path;
  if (normalized === "/") {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createProtocolHandler.path",
      "protocol path must not claim the application root",
    );
  }
  return normalized;
}

function declaredContentLength(request: Request): number | undefined {
  const raw = request.headers.get("content-length");
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function body(request: Request, limits: HandoffLimits): Promise<unknown> {
  const declared = declaredContentLength(request);
  if (declared !== undefined && declared > limits.maxPayloadBytes) {
    throw new HandoffError(
      "PAYLOAD_TOO_LARGE",
      "request.body",
      `wire payload exceeds maxPayloadBytes (${limits.maxPayloadBytes})`,
    );
  }
  const text = await request.text();
  if (!text) {
    throw new AdapterError(
      "INVALID_REQUEST",
      "request.body",
      "version 1 Handoff invocation is required",
    );
  }
  guardRawWireBytes(text, limits, "request.body");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AdapterError(
      "INVALID_REQUEST",
      "request.body",
      "request body must be valid JSON",
    );
  }
}

function rejectionResponse(rejection: HandoffRejection): Response {
  if (rejection.kind === "internal") {
    return json(
      {
        error: {
          kind: "internal",
          code: rejection.code,
          message: rejection.message,
        },
      },
      500,
    );
  }
  const status =
    rejection.code === "PAYLOAD_TOO_LARGE"
      ? 413
      : httpStatusForRejectionCode(rejection.code);
  return json(
    {
      error: {
        kind: "protocol",
        code: rejection.code,
        path: rejection.path,
        ...(rejection.issues === undefined ? {} : { issues: rejection.issues }),
        message: rejection.message,
      },
    },
    status,
  );
}

function errorResponse(error: unknown): Response {
  if (error instanceof HandoffError) {
    return rejectionResponse({
      kind: "protocol",
      certainty: "not-started",
      code: error.code,
      path: error.path,
      ...(error.issues === undefined ? {} : { issues: error.issues }),
      isConflict: isConflictRejectionCode(error.code),
      message: "The version 1 Handoff invocation was rejected.",
    });
  }
  if (error instanceof AdapterError) {
    return rejectionResponse({
      kind: "protocol",
      certainty: "not-started",
      code: error.code,
      path: error.path,
      isConflict: isConflictRejectionCode(error.code),
      message: "The version 1 Handoff invocation was rejected.",
    });
  }
  return rejectionResponse({
    kind: "internal",
    certainty: "not-started",
    code: "REMOTE_EXECUTION_FAILED",
    message: "The interaction could not be completed.",
  });
}

/** Opt-in version 1 Handoff protocol for one pinned live Binding or BindingSlot. */
export function createProtocolHandler<Context>(
  options: CreateProtocolHandlerOptions<Context>,
): HttpHandler {
  if (!options || typeof options.context !== "function") {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createProtocolHandler.context",
      "context must resolve one invocation-scoped host value",
    );
  }
  const limits =
    options.limits === undefined
      ? DEFAULT_HANDOFF_LIMITS
      : validateHandoffLimits(options.limits);
  const base = protocolPath(options.path);
  const dispatcher = createHandoffDispatcher<Context>(
    options.binding,
    options.limits === undefined ? {} : { limits },
  );

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === `${base}/manifest`) {
      try {
        const manifest = await dispatcher.inspect();
        const etag = `"${manifest.bindingDigest}"`;
        if (request.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers: { etag } });
        }
        return json(manifest, 200, { etag, "cache-control": "no-cache" });
      } catch (error) {
        return errorResponse(error);
      }
    }
    if (request.method === "POST" && url.pathname === `${base}/invoke`) {
      let rawBody: unknown;
      try {
        rawBody = await body(request, limits);
      } catch (error) {
        return errorResponse(error);
      }
      const result = await dispatcher.dispatch(rawBody, () =>
        options.context(request),
      );
      if (result.kind === "outcome") {
        return json(result.outcome, statusForRemoteResult(result.outcome));
      }
      return rejectionResponse(result.rejection);
    }
    return json(
      {
        error: {
          kind: "protocol",
          code: "ROUTE_NOT_FOUND",
          path: "request.url",
          message: "No version 1 protocol route matched.",
        },
      },
      404,
    );
  };
}

export type FetchTransportOptions = Readonly<{
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
  headers?: HeadersInit;
}>;

/** Fetch transport for the exact two-endpoint version 1 protocol. */
export function fetchTransport(options: FetchTransportOptions): ClientTransport {
  const fetcher = options.fetch ?? globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "fetchTransport.fetch",
      "fetch is unavailable",
    );
  }
  const base = options.baseUrl.replace(/\/+$/u, "");
  if (!base) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "fetchTransport.baseUrl",
      "baseUrl is required",
    );
  }
  const baseHeaders =
    options.headers === undefined ? undefined : new Headers(options.headers);

  return Object.freeze({
    async inspect(
      inspectOptions?: ClientInspectOptions,
    ): Promise<ClientInspectResult> {
      const headers = new Headers(baseHeaders);
      if (inspectOptions?.ifNoneMatch !== undefined) {
        headers.set("if-none-match", inspectOptions.ifNoneMatch);
      }
      const hasHeaders = !headers.entries().next().done;
      const response = await fetcher(`${base}/manifest`, {
        method: "GET",
        ...(hasHeaders ? { headers } : {}),
        ...(inspectOptions?.signal === undefined
          ? {}
          : { signal: inspectOptions.signal }),
      });
      if (response.status === 304) {
        const etag = response.headers.get("etag") ?? undefined;
        return Object.freeze({
          notModified: true as const,
          ...(etag === undefined ? {} : { etag }),
        });
      }
      if (!response.ok) {
        throw new AdapterError(
          "TRANSPORT_FAILURE",
          "transport.inspect",
          `transport returned HTTP ${response.status}`,
        );
      }
      let manifest: unknown;
      try {
        manifest = await response.json();
      } catch {
        throw new AdapterError(
          "INVALID_RESPONSE",
          "transport.inspect",
          "transport returned invalid JSON",
        );
      }
      if (inspectOptions === undefined) {
        return manifest as ProjectionBindingManifest;
      }
      const etag = response.headers.get("etag") ?? undefined;
      return Object.freeze({
        manifest: manifest as ProjectionBindingManifest,
        ...(etag === undefined ? {} : { etag }),
      });
    },
    async invoke(
      invocation: HandoffInvocation,
      framing?: ClientInvokeFraming,
    ): Promise<HandoffOutcome> {
      const headers = new Headers(baseHeaders);
      if (framing?.headers) {
        new Headers(framing.headers).forEach((value, key) => {
          headers.set(key, value);
        });
      }
      headers.set("content-type", "application/json");
      const response = await fetcher(`${base}/invoke`, {
        method: "POST",
        headers,
        body: JSON.stringify(invocation),
        ...(framing?.signal === undefined ? {} : { signal: framing.signal }),
      });
      return (await responseJson(
        response,
        "transport.invoke",
        true,
      )) as HandoffOutcome;
    },
  });
}

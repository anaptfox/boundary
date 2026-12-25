import type {
  InteractionMode,
  ProjectedInteractionHandle,
  ProjectionBinding,
} from "@foxworth/boundary";
import {
  AdapterError,
  DEFAULT_HANDOFF_LIMITS,
  HandoffError,
  createCheckedHandoff,
  createHandoffInvocation,
  guardRawWireBytes,
  guardUntrustedPayload,
  statusForRemoteResult,
  validateHandoffLimits,
  type HandoffDiagnosticCode,
  type HandoffInvocation,
  type HandoffLimits,
  type InteractionHasInput,
  type InteractionInput,
  type RemoteCallResult,
} from "@foxworth/boundary/handoff";
import {
  compileExposure,
  faultResult,
  invokePreparedInteraction,
  sanitizedInternalResult,
} from "#handoff/internal";
import {
  modeForHandle,
  interactionKey,
  snapshotProjectedHandle,
  type AnyProjectedInteractionHandle,
} from "@foxworth/boundary/handoff";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type HttpHandler = (request: Request) => Promise<Response>;

export type RouteInputContext = Readonly<{
  request: Request;
  params: Readonly<Record<string, string>>;
  query: Readonly<Record<string, string | readonly string[]>>;
  body(): Promise<unknown>;
}>;

type RouteBaseOptions = Readonly<{
  method: HttpMethod;
  path: string;
  mode?: InteractionMode;
  successStatus?: number;
  headers?: Readonly<Record<string, string>>;
}>;

export type RouteOptions<Handle extends AnyProjectedInteractionHandle> =
  InteractionHasInput<Handle> extends false
    ? RouteBaseOptions & Readonly<{ input?: never }>
    : RouteBaseOptions & Readonly<{
        input?: (context: RouteInputContext) =>
          | InteractionInput<Handle>
          | Promise<InteractionInput<Handle>>;
      }>;

export type HttpRoute<
  Handle extends AnyProjectedInteractionHandle = AnyProjectedInteractionHandle,
> = Readonly<{
  handle: Handle;
  mode: InteractionMode;
  method: HttpMethod;
  path: string;
  inputMapping: "default" | "custom";
  successStatus?: number;
  headers?: Readonly<Record<string, string>>;
}>;

type RouteRuntime = Readonly<{
  handle: AnyProjectedInteractionHandle;
  mode: InteractionMode;
  method: HttpMethod;
  path: string;
  pattern: RegExp;
  parameters: readonly string[];
  input?: (context: RouteInputContext) => unknown | Promise<unknown>;
  successStatus?: number;
  headers: Readonly<Record<string, string>>;
}>;

const routeRuntimes = new WeakMap<object, RouteRuntime>();
const requestFailures = new WeakMap<
  object,
  Readonly<{ path: string; message: string }>
>();
const PATH_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]*$/u;

function requestFailure(path: string, message: string): AdapterError {
  const error = new AdapterError("INVALID_REQUEST", path, message);
  requestFailures.set(error, Object.freeze({ path, message }));
  return error;
}

function declarationError(path: string, message: string): AdapterError {
  return new AdapterError("INVALID_DECLARATION", path, message);
}

function pathPattern(path: string): {
  readonly pattern: RegExp;
  readonly parameters: readonly string[];
} {
  if (!path.startsWith("/") || path.includes("?") || path.includes("#")) {
    throw declarationError("route.path", "route paths must be absolute pathnames without query or fragment");
  }
  const parameters: string[] = [];
  const pieces = path.split("/").filter(Boolean).map((segment) => {
    if (segment.startsWith("{") && segment.endsWith("}")) {
      const name = segment.slice(1, -1);
      if (!PATH_SEGMENT.test(name) || parameters.includes(name)) {
        throw declarationError("route.path", `invalid or duplicate route parameter: ${name}`);
      }
      parameters.push(name);
      return "([^/]+)";
    }
    if (segment.includes("{") || segment.includes("}")) {
      throw declarationError("route.path", "route parameters must occupy a complete path segment");
    }
    return segment.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  });
  return {
    pattern: new RegExp(`^/${pieces.join("/")}${path.endsWith("/") && pieces.length > 0 ? "/" : ""}$`, "u"),
    parameters: Object.freeze(parameters),
  };
}

export function route<Handle extends AnyProjectedInteractionHandle>(
  handleValue: Handle,
  options: RouteOptions<Handle>,
): HttpRoute<Handle> {
  const handle = snapshotProjectedHandle(handleValue, "route.handle");
  const mode = modeForHandle(handle, options.mode, "route.mode");
  const method = options.method?.toUpperCase() as HttpMethod;
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    throw declarationError("route.method", `unsupported HTTP method: ${String(options.method)}`);
  }
  const parsedPath = pathPattern(options.path);
  if (handle.inputArity === 0 && parsedPath.parameters.length > 0) {
    throw declarationError("route.path", `${handle.interactionId} takes no input and cannot bind path parameters`);
  }
  if (handle.inputArity === 0 && options.input !== undefined) {
    throw declarationError("route.input", `${handle.interactionId} takes no input and cannot declare an input mapping`);
  }
  if (
    options.successStatus !== undefined &&
    (!Number.isInteger(options.successStatus) ||
      options.successStatus < 200 ||
      options.successStatus > 299 ||
      options.successStatus === 204 ||
      options.successStatus === 205)
  ) {
    throw declarationError("route.successStatus", "successStatus must be a body-bearing 2xx integer");
  }
  if (options.input !== undefined && typeof options.input !== "function") {
    throw declarationError("route.input", "input must be a function");
  }
  const headers = Object.freeze({ ...options.headers });
  const declaration = Object.freeze({
    handle: handleValue,
    mode,
    method,
    path: options.path,
    inputMapping: options.input === undefined ? "default" : "custom",
    ...(options.successStatus === undefined ? {} : { successStatus: options.successStatus }),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
  }) as HttpRoute<Handle>;
  routeRuntimes.set(declaration, Object.freeze({
    handle,
    mode,
    method,
    path: options.path,
    ...parsedPath,
    ...(options.input === undefined ? {} : { input: options.input as NonNullable<RouteRuntime["input"]> }),
    ...(options.successStatus === undefined ? {} : { successStatus: options.successStatus }),
    headers,
  }));
  return declaration;
}

function queryObject(url: URL): Readonly<Record<string, string | readonly string[]>> {
  const values: Record<string, string | readonly string[]> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(key);
    values[key] = all.length === 1 ? all[0]! : Object.freeze(all);
  }
  return Object.freeze(values);
}

const BOUNDS_ERROR_CODES = new Set<HandoffDiagnosticCode>([
  "PAYLOAD_TOO_LARGE",
  "PAYLOAD_TOO_DEEP",
  "PAYLOAD_CONTAINER_TOO_WIDE",
  "PAYLOAD_STRING_TOO_LONG",
  "PAYLOAD_TOO_MANY_NODES",
]);

function declaredContentLength(request: Request): number | undefined {
  const raw = request.headers.get("content-length");
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function manifestSafeLimits(limits: HandoffLimits): HandoffLimits {
  return Object.freeze({
    maxPayloadBytes: Math.max(DEFAULT_HANDOFF_LIMITS.maxPayloadBytes, limits.maxPayloadBytes),
    maxJsonDepth: Math.max(DEFAULT_HANDOFF_LIMITS.maxJsonDepth, limits.maxJsonDepth),
    maxContainerEntries: Math.max(DEFAULT_HANDOFF_LIMITS.maxContainerEntries, limits.maxContainerEntries),
    maxStringLength: Math.max(DEFAULT_HANDOFF_LIMITS.maxStringLength, limits.maxStringLength),
    maxTotalNodes: Math.max(DEFAULT_HANDOFF_LIMITS.maxTotalNodes, limits.maxTotalNodes),
  });
}

async function requestBody(request: Request, limits: HandoffLimits): Promise<unknown> {
  const declared = declaredContentLength(request);
  if (declared !== undefined && declared > limits.maxPayloadBytes) {
    throw new HandoffError(
      "PAYLOAD_TOO_LARGE",
      "request.body",
      `wire payload exceeds maxPayloadBytes (${limits.maxPayloadBytes})`,
    );
  }
  const text = await request.text();
  if (!text) return {};
  guardRawWireBytes(text, limits, "request.body");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw requestFailure("request.body", "request body must be valid JSON");
  }
}

function matchRoute(
  routes: readonly RouteRuntime[],
  request: Request,
): Readonly<{ route: RouteRuntime; params: Readonly<Record<string, string>> }> | undefined {
  const url = new URL(request.url);
  for (const route of routes) {
    if (route.method !== request.method) continue;
    const match = route.pattern.exec(url.pathname);
    if (!match) continue;
    const params: Record<string, string> = {};
    for (const [index, name] of route.parameters.entries()) {
      try {
        params[name] = decodeURIComponent(match[index + 1]!);
      } catch {
        throw requestFailure(`request.params.${name}`, "path parameter is not valid URI encoding");
      }
    }
    return Object.freeze({ route, params: Object.freeze(params) });
  }
  return undefined;
}

function mergePathInput(body: unknown, params: Readonly<Record<string, string>>): unknown {
  if (Object.keys(params).length === 0) return body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw requestFailure("request.body", "a route with path parameters requires an object input");
  }
  return Object.freeze({ ...(body as Record<string, unknown>), ...params });
}

async function routeInput(route: RouteRuntime, context: RouteInputContext): Promise<unknown> {
  if (route.handle.inputArity === 0) {
    if (Object.keys(context.params).length > 0 || Object.keys(context.query).length > 0) {
      throw requestFailure(`${route.handle.interactionId}.input`, "this interaction takes no input");
    }
    if (route.method !== "GET") {
      const body = await context.body();
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length > 0) {
        throw requestFailure(`${route.handle.interactionId}.input`, "a no-input interaction accepts only an empty JSON object");
      }
    }
    return null;
  }
  if (route.input) return route.input(context);
  if (route.method === "GET") return Object.freeze({ ...context.query, ...context.params });
  return mergePathInput(await context.body(), context.params);
}

function json(body: unknown, status: number, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...Object.fromEntries(new Headers(headers).entries()),
    },
  });
}

function compileRoutes(routes: readonly HttpRoute[]): readonly RouteRuntime[] {
  const seen = new Set<string>();
  return Object.freeze(routes.map((declaration, index) => {
    const runtime = routeRuntimes.get(declaration);
    if (!runtime) throw declarationError(`routes[${index}]`, "routes must be created by route()");
    const key = `${runtime.method} ${runtime.path}`;
    if (seen.has(key)) {
      throw new AdapterError("DUPLICATE_DECLARATION", `routes[${index}]`, `duplicate route: ${key}`);
    }
    seen.add(key);
    return runtime;
  }));
}

export type CreateHttpHandlerOptions<Context> = Readonly<{
  binding: ProjectionBinding<any, Context>;
  context(request: Request): Context | Promise<Context>;
  routes: readonly HttpRoute[];
  limits?: Partial<HandoffLimits>;
}>;

/** Build a Fetch-native adapter over one exact live Binding. */
export function createHttpHandler<Context>(
  options: CreateHttpHandlerOptions<Context>,
): HttpHandler {
  if (!options || typeof options.context !== "function") {
    throw declarationError("createHttpHandler.context", "context must resolve one invocation-scoped host value");
  }
  const limits = validateHandoffLimits(options.limits);
  const handoffLimits = options.limits === undefined ? undefined : manifestSafeLimits(limits);
  const routes = compileRoutes(options.routes);
  const exposure = createCheckedHandoff(options.binding, handoffLimits).then((handoff) =>
    compileExposure(handoff, routes.map((entry) => ({
      handle: entry.handle,
      mode: entry.mode,
    }))),
  );

  return async (request: Request): Promise<Response> => {
    let matched: ReturnType<typeof matchRoute>;
    try {
      matched = matchRoute(routes, request);
    } catch {
      return json({ error: { kind: "protocol", code: "INVALID_REQUEST", message: "The request path is invalid." } }, 400);
    }
    if (!matched) {
      return json({ error: { kind: "protocol", code: "ROUTE_NOT_FOUND", message: "No route matched." } }, 404);
    }
    let compiled: Awaited<typeof exposure>;
    try {
      compiled = await exposure;
    } catch {
      return json({
        certainty: "not-started",
        error: {
          kind: "internal",
          code: "ADAPTER_INITIALIZATION_FAILED",
          message: "The HTTP adapter could not initialize its declared exposure.",
        },
      }, 500);
    }
    const exposed = compiled.interactions.get(interactionKey(
      matched.route.handle.interactionId,
      matched.route.mode,
    ));
    if (!exposed) {
      return json({
        certainty: "not-started",
        error: {
          kind: "internal",
          code: "ADAPTER_INITIALIZATION_FAILED",
          message: "The HTTP adapter could not resolve its declared route.",
        },
      }, 500);
    }
    const url = new URL(request.url);
    let bodyPromise: Promise<unknown> | undefined;
    const inputContext: RouteInputContext = Object.freeze({
      request,
      params: matched.params,
      query: queryObject(url),
      body() {
        return (bodyPromise ??= requestBody(request, limits));
      },
    });
    let invocation: HandoffInvocation;
    let context: Context;
    try {
      const input = await routeInput(matched.route, inputContext);
      guardUntrustedPayload(input, limits, "request.body");
      context = await options.context(request);
      invocation = await createHandoffInvocation(
        compiled.manifest,
        exposed.binding.interactionId,
        exposed.binding.mode,
        input as HandoffInvocation["input"],
        handoffLimits,
      );
    } catch (error) {
      if (error instanceof HandoffError && BOUNDS_ERROR_CODES.has(error.code)) {
        const status = error.code === "PAYLOAD_TOO_LARGE" ? 413 : 400;
        return json({
          error: {
            kind: "protocol",
            code: error.code,
            path: error.path,
            message: error.code === "PAYLOAD_TOO_LARGE"
              ? "The request payload exceeds the configured Handoff byte limit."
              : "The request payload exceeds the configured Handoff structural limits.",
          },
        }, status, matched.route.headers);
      }
      const issue = error instanceof AdapterError
        ? requestFailures.get(error)
        : undefined;
      const result = issue === undefined
        ? faultResult(compiled, exposed, "realization-failed")
        : faultResult(compiled, exposed, "invalid-input", [issue]);
      return json(result, statusForRemoteResult(result), matched.route.headers);
    }
    let result: RemoteCallResult;
    try {
      result = await invokePreparedInteraction(compiled, invocation, context);
    } catch {
      result = sanitizedInternalResult(compiled, exposed);
    }
    const status =
      result.result.kind === "returned" || result.result.kind === "proposed"
        ? (matched.route.successStatus ?? statusForRemoteResult(result))
        : statusForRemoteResult(result);
    return json(result, status, matched.route.headers);
  };
}

export type { ProjectedInteractionHandle };

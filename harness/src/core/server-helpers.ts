import {
  AdapterError,
  DEFAULT_HANDOFF_LIMITS,
  HandoffError,
  guardRawWireBytes,
  guardUntrustedPayload,
  httpStatusForRejectionCode,
  statusForRemoteResult,
  type HandoffDispatcher,
  type HandoffExecutable,
  type HandoffLimits,
  type HandoffRejection,
} from "@foxworth/boundary/handoff";
import type { InteractionMode, JsonValue } from "@foxworth/boundary/program";
import {
  bearerTokenFrom,
  jsonResponse,
  statusForEnvelope,
  unauthorizedResponse,
} from "./capabilities";
import type { TypedToolOutput } from "./discovery";
import { createRequestId, errorEnvelope } from "./envelopes";
import type { AuthenticatedGrant, GrantAuthorizer } from "./grants";
import { resolveHarnessOwner, type HarnessOwnerAccess } from "./owner";

export type { HarnessOwnerAccess, HarnessOwnerIdentity } from "./owner";

export type HarnessCallerIdentity =
  | Readonly<{ kind: "owner"; principal: string }>
  | Readonly<{ kind: "grant"; grant: AuthenticatedGrant }>
  | Readonly<{ kind: "anonymous" }>;

export type AuthOutcome =
  | Readonly<{ ok: true; caller: HarnessCallerIdentity; binding?: HandoffExecutable }>
  | Readonly<{ ok: false; response: Response }>;

export function isTypedToolOutput(value: unknown): value is TypedToolOutput<JsonValue> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "value" in value &&
    typeof (value as { modelOutput?: unknown }).modelOutput === "string"
  );
}

/** The published schema for a no-input operation is an empty object, so `{}` counts as no input. */
export function isEmptyInput(input: JsonValue | undefined): boolean {
  return input === undefined || input === null ||
    (typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 0);
}

export async function authenticateHarnessCaller(
  request: Request,
  options: Readonly<{
    owner: HarnessOwnerAccess;
    grants?: GrantAuthorizer;
    location: string | undefined;
    requestId: string;
  }>,
): Promise<AuthOutcome> {
  const token = bearerTokenFrom(request);
  const owner = await resolveHarnessOwner(request, options.owner);
  if (owner) {
    return {
      ok: true,
      caller: Object.freeze({ kind: "owner" as const, principal: owner.principal }),
    };
  }

  if (token && options.grants) {
    const grantAuth = await options.grants.authenticateGrant({
      token,
      location: options.location,
      requestId: options.requestId,
    });
    if (!grantAuth.ok) {
      return { ok: false, response: jsonResponse(grantAuth, statusForEnvelope(grantAuth)) };
    }
    return {
      ok: true,
      caller: Object.freeze({ kind: "grant" as const, grant: grantAuth.grant }),
      ...(grantAuth.binding ? { binding: grantAuth.binding } : {}),
    };
  }
  return { ok: false, response: unauthorizedResponse(options.requestId) };
}

export type ParsedInvokeBody = Readonly<{
  requestId: string;
  opName: string;
  mode?: InteractionMode;
  input: JsonValue | undefined;
  spillFormat: string | undefined;
}>;

/**
 * Boundary validates the host-authored manifest against the same limits as
 * untrusted payloads, so a tightened limit must not shrink it below defaults.
 */
export function manifestSafeLimits(limits: HandoffLimits): HandoffLimits {
  return Object.freeze({
    maxPayloadBytes: Math.max(DEFAULT_HANDOFF_LIMITS.maxPayloadBytes, limits.maxPayloadBytes),
    maxJsonDepth: Math.max(DEFAULT_HANDOFF_LIMITS.maxJsonDepth, limits.maxJsonDepth),
    maxContainerEntries: Math.max(DEFAULT_HANDOFF_LIMITS.maxContainerEntries, limits.maxContainerEntries),
    maxStringLength: Math.max(DEFAULT_HANDOFF_LIMITS.maxStringLength, limits.maxStringLength),
    maxTotalNodes: Math.max(DEFAULT_HANDOFF_LIMITS.maxTotalNodes, limits.maxTotalNodes),
  });
}

function rejectedPayload(error: HandoffError, requestId: string | undefined): Response {
  return jsonResponse(
    errorEnvelope(
      {
        code: error.code,
        disposition: "validation",
        message: error.message,
        retry: "after-correction",
      },
      { requestId, delivery: "not_started" },
    ),
    error.code === "PAYLOAD_TOO_LARGE" ? 413 : 400,
  );
}

export async function parseInvokeBody(
  request: Request,
  limits?: Partial<HandoffLimits>,
): Promise<Readonly<{ ok: true; body: ParsedInvokeBody } | { ok: false; response: Response }>> {
  const headerRequestId = request.headers.get("x-request-id")?.trim() || undefined;
  let payload: Record<string, unknown>;
  try {
    const bytes = new Uint8Array(await request.arrayBuffer());
    guardRawWireBytes(bytes, limits);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TypeError("body must be a JSON object");
    }
    payload = parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HandoffError) {
      return { ok: false, response: rejectedPayload(error, headerRequestId) };
    }
    return {
      ok: false,
      response: jsonResponse(
        errorEnvelope(
          {
            code: "INVALID_JSON_BODY",
            disposition: "validation",
            message: "Invoke request body must be a valid JSON object.",
            retry: "after-correction",
          },
          { requestId: headerRequestId, delivery: "not_started" },
        ),
        400,
      ),
    };
  }

  const requestId =
    typeof payload.requestId === "string" && payload.requestId.trim()
      ? payload.requestId.trim()
      : headerRequestId ?? createRequestId();
  const opName =
    typeof payload.operation === "string"
      ? payload.operation.trim()
      : typeof payload.interactionId === "string"
        ? payload.interactionId.trim()
        : "";
  const mode = payload.mode;
  if (mode !== undefined && mode !== "direct" && mode !== "request") {
    return { ok: false, response: jsonResponse(invalidMode(requestId), 400) };
  }
  if (payload.input !== undefined) {
    try {
      guardUntrustedPayload(payload.input, limits, "input");
    } catch (error) {
      if (!(error instanceof HandoffError)) throw error;
      return { ok: false, response: rejectedPayload(error, requestId) };
    }
  }
  return {
    ok: true,
    body: {
      requestId,
      opName,
      mode,
      input: payload.input as JsonValue | undefined,
      spillFormat: typeof payload.spillFormat === "string" ? payload.spillFormat : undefined,
    },
  };
}

export function invalidMode(requestId: string) {
  return errorEnvelope({
    code: "INVALID_MODE", disposition: "validation", retry: "after-correction",
    message: "Mode must be direct or request.",
  }, { requestId, delivery: "not_started" });
}

export function selectMode(
  modes: readonly InteractionMode[],
  supplied: InteractionMode | undefined,
  requestId: string,
) {
  const mode = supplied ?? (modes.length === 1 ? modes[0] : undefined);
  if (mode && modes.includes(mode)) return { ok: true as const, mode };
  const ambiguous = supplied === undefined && modes.length > 1;
  return errorEnvelope({
    code: ambiguous ? "MODE_REQUIRED" : "MODE_NOT_AVAILABLE",
    disposition: "validation", retry: "after-correction",
    message: ambiguous ? "Choose the operation mode explicitly." : "Operation mode unavailable.",
    details: { modes: [...modes] },
  }, { requestId, delivery: "not_started" });
}


function protocolRejectionResponse(rejection: HandoffRejection): Response {
  if (rejection.kind === "internal") {
    const { kind, code, message } = rejection;
    return jsonResponse({ error: { kind, code, message } }, 500);
  }
  const { kind, code, path, issues, message } = rejection;
  return jsonResponse(
    { error: { kind, code, path, ...(issues === undefined ? {} : { issues }), message } },
    code === "PAYLOAD_TOO_LARGE" ? 413 : httpStatusForRejectionCode(code),
  );
}

function protocolErrorResponse(error: unknown): Response {
  if (!(error instanceof HandoffError || error instanceof AdapterError)) {
    return protocolRejectionResponse({
      kind: "internal",
      certainty: "not-started",
      code: "REMOTE_EXECUTION_FAILED",
      message: "The interaction could not be completed.",
    });
  }
  return protocolRejectionResponse({
    kind: "protocol",
    certainty: "not-started",
    code: error.code,
    path: error.path,
    ...(error instanceof HandoffError && error.issues ? { issues: error.issues } : {}),
    isConflict: false,
    message: "The version 1 Handoff invocation was rejected.",
  });
}

/**
 * The version 1 `/protocol` wire over one cached dispatcher. Unlike Boundary's
 * `createProtocolHandler`, the invocation context is supplied per request.
 */
export async function handleProtocolRequest<Context>(
  request: Request,
  options: Readonly<{
    dispatcher: HandoffDispatcher<Context>;
    path: string;
    limits?: Partial<HandoffLimits>;
    context: () => Promise<Context>;
  }>,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname === `${options.path}/manifest`) {
    try {
      const manifest = await options.dispatcher.inspect();
      const etag = `"${manifest.bindingDigest}"`;
      if (request.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      return jsonResponse(manifest, 200, { etag, "cache-control": "no-cache" });
    } catch (error) {
      return protocolErrorResponse(error);
    }
  }
  if (request.method === "POST" && pathname === `${options.path}/invoke`) {
    let invocation: unknown;
    try {
      const bytes = new Uint8Array(await request.arrayBuffer());
      guardRawWireBytes(bytes, options.limits, "request.body");
      try {
        invocation = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new AdapterError("INVALID_REQUEST", "request.body", "request body must be valid JSON");
      }
    } catch (error) {
      return protocolErrorResponse(error);
    }
    const result = await options.dispatcher.dispatch(invocation, options.context);
    return result.kind === "outcome"
      ? jsonResponse(result.outcome, statusForRemoteResult(result.outcome))
      : protocolRejectionResponse(result.rejection);
  }
  return jsonResponse(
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
}

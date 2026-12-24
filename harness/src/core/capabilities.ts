import type { JsonObject } from "@foxworth/boundary/program";
import type { RevisionStore } from "./cas";
import type { HarnessOwnerIdentity } from "./access";
import { createRequestId, errorEnvelope, okEnvelope, type HarnessEnvelope } from "./envelopes";

export const expectedBindingDigestHeader = "x-harness-expected-binding-digest";

export type ClientCapabilities = Readonly<{
  interactive?: boolean;
  streaming?: boolean;
  multimodal?: boolean;
  preview?: boolean;
  float?: boolean;
  terminal?: boolean;
  maxInlineBytes?: number;
  extra?: JsonObject;
}>;

export type ServerCapabilities = Readonly<{
  streaming: boolean;
  multimodal: boolean;
  discovery: boolean;
  protocol: boolean;
  surface: boolean;
  extra?: JsonObject;
}>;

export type NegotiatedCapabilities = Readonly<{
  streaming: boolean;
  multimodal: boolean;
  interactive: boolean;
  preview: boolean;
  float: boolean;
  terminal: boolean;
  maxInlineBytes?: number;
}>;

export function locationHeaderName(app: string): string {
  const slug = app.trim().toLowerCase().replace(/[^a-z0-9-]+/gu, "-");
  return `x-${slug || "boundary"}-directory`;
}

export function capabilitiesHeaderName(app: string): string {
  const slug = app.trim().toLowerCase().replace(/[^a-z0-9-]+/gu, "-");
  return `x-${slug || "boundary"}-capabilities`;
}

export function parseClientCapabilities(
  headers: Headers,
  headerName: string,
): ClientCapabilities {
  const raw = headers.get(headerName);
  if (!raw) return Object.freeze({});
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Object.freeze({});
    }
    return Object.freeze({
      ...(typeof parsed.interactive === "boolean" ? { interactive: parsed.interactive } : {}),
      ...(typeof parsed.streaming === "boolean" ? { streaming: parsed.streaming } : {}),
      ...(typeof parsed.multimodal === "boolean" ? { multimodal: parsed.multimodal } : {}),
      ...(typeof parsed.preview === "boolean" ? { preview: parsed.preview } : {}),
      ...(typeof parsed.float === "boolean" ? { float: parsed.float } : {}),
      ...(typeof parsed.terminal === "boolean" ? { terminal: parsed.terminal } : {}),
      ...(typeof parsed.maxInlineBytes === "number" &&
      Number.isFinite(parsed.maxInlineBytes) &&
      parsed.maxInlineBytes > 0
        ? { maxInlineBytes: Math.floor(parsed.maxInlineBytes) }
        : {}),
    });
  } catch {
    return Object.freeze({});
  }
}

export function negotiateCapabilities(
  server: ServerCapabilities,
  client: ClientCapabilities,
  defaultMaxInlineBytes?: number,
): NegotiatedCapabilities {
  return Object.freeze({
    streaming: server.streaming && (client.streaming ?? true),
    multimodal: server.multimodal && (client.multimodal ?? false),
    interactive: client.interactive ?? false,
    preview: client.preview ?? false,
    float: client.float ?? false,
    terminal: client.terminal ?? false,
    ...(client.maxInlineBytes !== undefined || defaultMaxInlineBytes !== undefined
      ? { maxInlineBytes: client.maxInlineBytes ?? defaultMaxInlineBytes }
      : {}),
  });
}

export function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...Object.fromEntries(new Headers(headers).entries()),
    },
  });
}

export function statusForEnvelope(envelope: HarnessEnvelope<unknown>): number {
  if (envelope.ok) return envelope.delivery === "awaiting_confirmation" ? 202 : 200;
  switch (envelope.error.disposition) {
    case "validation":
      return 400;
    case "policy_deny":
    case "user_reject":
      return envelope.delivery === "awaiting_confirmation" ? 409 : 403;
    case "conflict":
    case "stale":
      return 409;
    case "cancelled":
      return 499;
    case "declared_error":
      return 422;
    case "fault":
      return 500;
  }
}

export type AllowedOrigins =
  | readonly string[]
  | ((origin: string, request: Request) => boolean);

/** Constant-time string comparison safe for bearer tokens and secrets. */
export function constantTimeStringEquals(left: string, right: string): boolean {
  const maxLen = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let index = 0; index < maxLen; index += 1) {
    const a = index < left.length ? left.charCodeAt(index) : 0;
    const b = index < right.length ? right.charCodeAt(index) : 0;
    diff |= a ^ b;
  }
  return diff === 0;
}

/**
 * Create a constant-time bearer-token owner authenticator with an explicit principal.
 */
export function createTokenOwnerAuth(
  token: string,
  principal: string,
): (request: Request) => HarnessOwnerIdentity | null {
  if (!token.trim() || !principal.trim()) {
    throw new TypeError("createTokenOwnerAuth requires a non-empty token and principal");
  }
  const identity = Object.freeze({ principal: principal.trim() });
  return (request: Request): HarnessOwnerIdentity | null => {
    const presented = bearerTokenFrom(request);
    if (presented === undefined || !constantTimeStringEquals(presented, token)) return null;
    return identity;
  };
}

/**
 * Browser `Origin` gate: requests without an `Origin` header are allowed;
 * requests carrying a browser `Origin` header are rejected by default unless
 * explicitly permitted by `allowedOrigins`.
 */
export function isOriginAllowed(
  request: Request,
  allowedOrigins?: AllowedOrigins,
): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  if (allowedOrigins === undefined) return false;
  if (typeof allowedOrigins === "function") {
    return allowedOrigins(origin, request) === true;
  }
  const normalized = origin.trim();
  return allowedOrigins.some((entry) => entry.trim() === normalized);
}

export function originForbiddenResponse(origin: string, requestId?: string): Response {
  return jsonResponse(
    errorEnvelope(
      {
        code: "ORIGIN_FORBIDDEN",
        disposition: "policy_deny",
        message: `Browser origin "${origin}" is not permitted by this harness server.`,
        retry: "never",
        recovery: "Configure explicit `allowedOrigins` if browser access is intended.",
      },
      { requestId, delivery: "not_started" },
    ),
    403,
  );
}

export function unauthorizedResponse(requestId?: string): Response {
  return jsonResponse(
    errorEnvelope(
      {
        code: "UNAUTHORIZED",
        disposition: "policy_deny",
        message: "Caller is neither an authenticated owner nor a valid scoped grant.",
        retry: "after-correction",
        recovery: "Authenticate as owner or attach a valid Bearer grant token.",
      },
      { requestId, delivery: "not_started" },
    ),
    401,
  );
}

export async function handleSurfaceRequest<SurfaceState>(
  request: Request,
  localPath: string,
  surface: RevisionStore<SurfaceState>,
  requestId: string,
): Promise<Response | null> {
  if (request.method === "GET" && localPath === "/surface/state") {
    return jsonResponse(okEnvelope(surface.snapshot(), { requestId }), 200);
  }
  if (request.method === "POST" && localPath === "/surface/wait") {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const afterRevision =
      typeof body.afterRevision === "number" ? body.afterRevision : undefined;
    const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
    const env = await surface.wait({
      afterRevision,
      timeoutMs,
      requestId,
      signal: request.signal,
    });
    return jsonResponse(env, statusForEnvelope(env));
  }
  return null;
}

export function bearerTokenFrom(request: Request): string | undefined {
  const auth = request.headers.get("authorization");
  if (!auth) return undefined;
  const match = /^Bearer\s+(.+)$/iu.exec(auth.trim());
  return match?.[1]?.trim() || undefined;
}

export function normalizeBasePath(basePath: string | undefined): string {
  if (!basePath || basePath === "/") return "";
  const trimmed = basePath.replace(/\/+$/u, "");
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function handleDiscoveryRequest(
  localPath: string,
  url: URL,
  discovery: import("./discovery").DiscoveryCatalog,
  includeOwnerOnly: boolean,
): Response | null {
  if (localPath === "/discovery") {
    const query = url.searchParams.get("q");
    const tag = url.searchParams.get("tag") ?? undefined;
    const readOnlyOnly = url.searchParams.get("readOnly") === "true";
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Number(limitParam) : undefined;
    const operations =
      query !== null
        ? discovery.search(query, {
            includeOwnerOnly,
            readOnlyOnly,
            tag,
            ...(limit && Number.isFinite(limit) ? { limit } : {}),
          })
        : url.searchParams.get("all") === "true"
          ? discovery.listAll({ includeOwnerOnly })
          : discovery.listCore();
    return jsonResponse(
      okEnvelope(
        {
          bindingDigest: discovery.bindingDigest,
          totalOperations: discovery.totalOperations,
          operations,
        },
        { requestId: createRequestId("disc") },
      ),
      200,
    );
  }
  if (localPath.startsWith("/discovery/")) {
    const name = decodeURIComponent(localPath.slice("/discovery/".length));
    const detail = discovery.describe(name, { includeOwnerOnly });
    if (!detail) {
      return jsonResponse(
        errorEnvelope(
          {
            code: "OPERATION_NOT_FOUND",
            disposition: "validation",
            message: `Operation "${name}" was not found in discovery catalog.`,
            retry: "after-correction",
          },
          { requestId: createRequestId("disc"), delivery: "not_started" },
        ),
        404,
      );
    }
    return jsonResponse(okEnvelope({ ...detail, bindingDigest: discovery.bindingDigest }, { requestId: createRequestId("disc") }), 200);
  }
  return null;
}

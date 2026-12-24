import { isSha256Digest, type Sha256Digest } from "@foxworth/boundary/program";
import { locationHeaderName } from "./capabilities";
import {
  buildDiscoveryCatalog,
  type DiscoveryCatalog,
  type HarnessDiscoveryDetail,
  type HarnessDiscoverySummary,
} from "./discovery";
import type { HarnessEnvelope } from "./envelopes";
import type { ServerFetch } from "./message-port";

export type RemoteDiscoveryCatalogOptions = Readonly<{
  app: string;
  fetch: ServerFetch;
  baseUrl?: string;
  location?: string;
  token?: string;
  headers?: HeadersInit;
  /**
   * Query `GET /discovery?all=true` (default `true`) so both core and
   * non-core operations permitted for this caller are loaded into the catalog.
   */
  includeAll?: boolean;
  signal?: AbortSignal;
}>;

type DiscoveryListPayload = Readonly<{
  bindingDigest: Sha256Digest;
  totalOperations: number;
  operations: readonly HarnessDiscoverySummary[];
}>;

function collectSecrets(token: string | undefined, headers: HeadersInit | undefined): string[] {
  const secrets = new Set<string>();
  const trimmedToken = token?.trim();
  if (trimmedToken) secrets.add(trimmedToken);
  if (headers) {
    const auth = new Headers(headers).get("authorization")?.trim();
    if (auth) {
      secrets.add(auth);
      const bearer = /^Bearer\s+(.+)$/iu.exec(auth)?.[1]?.trim();
      if (bearer) secrets.add(bearer);
    }
  }
  return [...secrets].sort((left, right) => right.length - left.length);
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let sanitized = text.replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]");
  for (const secret of secrets) {
    if (secret.length > 0) {
      sanitized = sanitized.replaceAll(secret, "[REDACTED]");
    }
  }
  return sanitized;
}

function isEnvelopeObject(value: unknown): value is HarnessEnvelope<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { ok?: unknown }).ok === "boolean"
  );
}

export function isDiscoveryDetail(value: unknown): value is HarnessDiscoveryDetail {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.interactionId === "string" &&
    typeof candidate.alias === "string" &&
    Array.isArray(candidate.modes) && candidate.modes.length > 0 &&
    candidate.modes.every(mode => mode === "direct" || mode === "request") &&
    typeof candidate.summary === "string" &&
    typeof candidate.description === "string" &&
    typeof candidate.readOnly === "boolean" &&
    typeof candidate.core === "boolean" &&
    typeof candidate.ownerOnly === "boolean" &&
    Array.isArray(candidate.tags) &&
    Array.isArray(candidate.reads) &&
    Array.isArray(candidate.changes) &&
    (candidate.inputArity === 0 || candidate.inputArity === 1) &&
    candidate.inputSchema !== undefined
  );
}

function freezeDetail(detail: HarnessDiscoveryDetail): HarnessDiscoveryDetail {
  return Object.freeze({
    ...detail,
    modes: Object.freeze([...detail.modes]),
    tags: Object.freeze([...detail.tags]),
    reads: Object.freeze([...detail.reads]),
    changes: Object.freeze([...detail.changes]),
  });
}

async function fetchEnvelope<T>(
  serverFetch: ServerFetch,
  url: string,
  headers: Headers,
  secrets: readonly string[],
  signal: AbortSignal | undefined,
  stage: string,
): Promise<T> {
  let response: Response;
  try {
    response = await serverFetch(
      new Request(url, {
        method: "GET",
        headers,
        ...(signal === undefined ? {} : { signal }),
      }),
    );
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new Error(`Remote discovery ${stage} failed: ${redactSecrets(raw, secrets)}`);
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new Error(`Remote discovery ${stage} failed with HTTP ${response.status}.`);
  }

  if (!response.ok || !isEnvelopeObject(parsed) || !parsed.ok) {
    if (isEnvelopeObject(parsed) && !parsed.ok) {
      const code = redactSecrets(parsed.error.code, secrets);
      const message = redactSecrets(parsed.error.message, secrets);
      throw new Error(`Remote discovery ${stage} failed (${response.status} ${code}): ${message}`);
    }
    throw new Error(`Remote discovery ${stage} failed with HTTP ${response.status}.`);
  }

  return parsed.value as T;
}

/**
 * Authenticate against a remote harness server's `GET /discovery` and
 * `GET /discovery/:name` endpoints and construct a narrowed `DiscoveryCatalog`
 * for the caller. Fails closed on authentication/authorization errors (401/403)
 * and never leaks bearer tokens in error messages.
 */
export async function fetchRemoteDiscoveryCatalog(
  options: RemoteDiscoveryCatalogOptions,
): Promise<DiscoveryCatalog> {
  if (!options.app.trim()) {
    throw new TypeError("fetchRemoteDiscoveryCatalog requires a non-empty app name");
  }
  const baseUrl = (options.baseUrl ?? "http://harness.local").replace(/\/+$/u, "");
  const locHeader = locationHeaderName(options.app);
  const secrets = collectSecrets(options.token, options.headers);

  const buildHeaders = (): Headers => {
    const headers = new Headers(options.headers);
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);
    if (options.location) headers.set(locHeader, options.location);
    return headers;
  };

  const listUrl =
    options.includeAll === false ? `${baseUrl}/discovery` : `${baseUrl}/discovery?all=true`;
  const listValue = await fetchEnvelope<DiscoveryListPayload>(
    options.fetch,
    listUrl,
    buildHeaders(),
    secrets,
    options.signal,
    "list",
  );

  if (
    listValue === null ||
    typeof listValue !== "object" ||
    !isSha256Digest(listValue.bindingDigest) ||
    !Array.isArray(listValue.operations)
  ) {
    throw new Error("Remote discovery list returned a malformed catalog payload.");
  }

  const details = await Promise.all(
    listValue.operations.map(async (summary) => {
      if (!summary || typeof summary.interactionId !== "string" || !summary.interactionId) {
        throw new Error("Remote discovery list returned an operation without interactionId.");
      }
      const detail = await fetchEnvelope<HarnessDiscoveryDetail>(
        options.fetch,
        `${baseUrl}/discovery/${encodeURIComponent(summary.interactionId)}`,
        buildHeaders(),
        secrets,
        options.signal,
        `describe(${summary.interactionId})`,
      );
      if (!isDiscoveryDetail(detail) || detail.ownerOnly ||
          detail.bindingDigest !== listValue.bindingDigest ||
          detail.interactionId !== summary.interactionId || detail.name !== summary.name ||
          detail.alias !== summary.alias || detail.core !== summary.core ||
          JSON.stringify(detail.modes) !== JSON.stringify(summary.modes)) {
        throw new Error(
          `Remote discovery describe(${summary.interactionId}) returned a malformed detail payload.`,
        );
      }
      return freezeDetail(detail);
    }),
  );

  return buildDiscoveryCatalog(listValue.bindingDigest, details);
}

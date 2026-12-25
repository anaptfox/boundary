import type { ClientTransport } from "@foxworth/boundary/client";
import { fetchTransport } from "@foxworth/boundary/http";
import type { InteractionMode, JsonValue } from "@foxworth/boundary/program";
import type { RevisionState } from "./cas";
import type {
  HarnessDiscoveryDetail,
  HarnessDiscoverySummary,
} from "./discovery";
import { createRequestId, errorEnvelope, type HarnessEnvelope, type HarnessFailureEnvelope } from "./envelopes";
import type { ServerFetch } from "./message-port";
import {
  capabilitiesHeaderName,
  expectedBindingDigestHeader,
  locationHeaderName,
  type ClientCapabilities,
} from "./capabilities";
import { isDiscoveryDetail } from "./remote-discovery";
import type { HarnessHealth } from "./server";
import { carrierFailure, isHarnessEnvelope, transportFailure } from "./transport-outcome";

/** A client-side failure to send an invocation or confirm its reply. */
export class HarnessInvocationError extends Error {
  constructor(readonly envelope: HarnessFailureEnvelope) {
    super(envelope.error.message);
    this.name = "HarnessInvocationError";
  }
}

export type HarnessClientOptions = Readonly<{
  app: string;
  fetch: ServerFetch;
  baseUrl?: string;
  location?: string;
  token?: string;
  capabilities?: ClientCapabilities;
  headers?: HeadersInit;
  /**
   * Optional pinned `bindingDigest`. The client checks its own `/discovery` digest and sends the
   * pin with every invocation so the server can reject binding drift before dispatch.
   */
  expectedBindingDigest?: string;
}>;

export type HarnessInvokeOptions = Readonly<{
  mode?: InteractionMode;
  requestId?: string;
  location?: string;
  signal?: AbortSignal;
}>;

export type HarnessSurfaceWaitOptions = Readonly<{
  afterRevision?: number;
  timeoutMs?: number;
  location?: string;
  requestId?: string;
  signal?: AbortSignal;
}>;

export type HarnessClient = Readonly<{
  health(): Promise<HarnessHealth>;
  /** Verify the server's `bindingDigest` matches `expectedDigest` (or configured `expectedBindingDigest`), failing closed on drift. */
  assertBindingDigest(expectedDigest?: string): Promise<HarnessEnvelope<Readonly<{ bindingDigest: string }>>>;
  listCore(): Promise<HarnessEnvelope<{ bindingDigest: string; totalOperations: number; operations: readonly HarnessDiscoverySummary[] }>>;
  listAll(): Promise<HarnessEnvelope<{ bindingDigest: string; totalOperations: number; operations: readonly HarnessDiscoverySummary[] }>>;
  search(
    query: string,
    options?: Readonly<{ limit?: number; tag?: string; readOnly?: boolean; signal?: AbortSignal }>,
  ): Promise<HarnessEnvelope<{ bindingDigest: string; totalOperations: number; operations: readonly HarnessDiscoverySummary[] }>>;
  describe(name: string, options?: Readonly<{ signal?: AbortSignal }>): Promise<HarnessEnvelope<HarnessDiscoveryDetail>>;
  /** Rejects with `HarnessInvocationError` when the transport cannot confirm delivery. */
  invoke<Output = JsonValue>(
    operation: string,
    input?: JsonValue,
    options?: HarnessInvokeOptions,
  ): Promise<HarnessEnvelope<Output>>;
  surfaceState<State = JsonValue>(
    options?: Readonly<{ location?: string; requestId?: string; signal?: AbortSignal }>,
  ): Promise<HarnessEnvelope<RevisionState<State>>>;
  surfaceWait<State = JsonValue>(
    options?: HarnessSurfaceWaitOptions,
  ): Promise<HarnessEnvelope<RevisionState<State>>>;
  openEventStream(options?: Readonly<{ cursor?: string; location?: string; signal?: AbortSignal }>): Promise<Response>;
}>;

/** The courier `createRemoteSession` from `@foxworth/boundary/client` accepts. */
export type RemoteSessionTransport = ClientTransport;

export type RemoteSessionTransportOptions = Readonly<{
  /** Harness origin plus any server `basePath`; `/protocol` is appended. */
  baseUrl?: string;
  token?: string;
  headers?: HeadersInit;
  /** Sent as the app's location header; requires `app`. */
  location?: string;
  app?: string;
}>;

/** Boundary's version 1 protocol over any `ServerFetch`, for checked remote sessions. */
export function createRemoteSessionTransport(
  fetch: ServerFetch,
  options: RemoteSessionTransportOptions = {},
): RemoteSessionTransport {
  const baseUrl = (options.baseUrl ?? "http://harness.local").replace(/\/+$/u, "");
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.location !== undefined) {
    if (!options.app) throw new TypeError("createRemoteSessionTransport requires app with location");
    headers.set(locationHeaderName(options.app), options.location);
  }
  return fetchTransport({
    baseUrl: `${baseUrl}/protocol`,
    headers,
    // Refuse redirects so credentials and invocations stay with this harness.
    fetch: (input, init) => fetch(new Request(input, { ...init, redirect: "error" })),
  });
}

/**
 * Uniform client over any `ServerFetch` — works identically against an
 * embedded zero-port harness, a loopback TCP daemon, a Unix socket daemon, or
 * an Electron MessagePort bridge.
 */
export function createHarnessClient(options: HarnessClientOptions): HarnessClient {
  const baseUrl = (options.baseUrl ?? "http://harness.local").replace(/\/+$/u, "");
  const locHeader = locationHeaderName(options.app);
  const capHeader = capabilitiesHeaderName(options.app);
  let verifiedBindingDigest: string | null = null;

  function buildHeaders(
    extra: Readonly<{
      location?: string;
      requestId?: string;
      contentType?: string;
      lastEventId?: string;
    }> = {},
  ): Headers {
    const headers = new Headers(options.headers);
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);
    const location = extra.location ?? options.location;
    if (location) headers.set(locHeader, location);
    if (options.capabilities) headers.set(capHeader, JSON.stringify(options.capabilities));
    if (extra.requestId) headers.set("x-request-id", extra.requestId);
    if (extra.contentType) headers.set("content-type", extra.contentType);
    if (extra.lastEventId) headers.set("last-event-id", extra.lastEventId);
    return headers;
  }

  const fetchHealth = async (signal?: AbortSignal): Promise<HarnessHealth> => {
    const response = await options.fetch(
      new Request(`${baseUrl}/health`, { method: "GET", headers: buildHeaders(), signal }),
    );
    return (await response.json()) as HarnessHealth;
  };

  /** Ask for this caller's own digest: callers of one server can have different Bindings. */
  const checkBindingDigest = async (
    expectedDigest: string | undefined,
    requestId: string,
    signal?: AbortSignal,
    location?: string,
  ): Promise<HarnessEnvelope<Readonly<{ bindingDigest: string }>>> => {
    const response = await options.fetch(
      new Request(`${baseUrl}/discovery`, { method: "GET", headers: buildHeaders({ location, requestId }), signal }),
    );
    const listed: unknown = await response.json();
    if (!isHarnessEnvelope(listed)) throw new TypeError("Discovery returned a malformed envelope.");
    if (!listed.ok) return Object.freeze({ ...listed, requestId, delivery: "not_started" as const });
    const { bindingDigest } = listed.value as Readonly<{ bindingDigest?: unknown }>;
    if (typeof bindingDigest !== "string") throw new TypeError("Discovery returned no bindingDigest.");
    if (expectedDigest && bindingDigest !== expectedDigest) {
      return errorEnvelope(
        {
          code: "BINDING_DIGEST_MISMATCH",
          disposition: "stale",
          message: `Pinned bindingDigest mismatch: expected ${expectedDigest}, observed ${bindingDigest}.`,
          retry: "refresh",
          recovery: "Refresh the pinned bindingDigest after inspecting the updated Binding manifest.",
        },
        { requestId, delivery: "not_started" },
      );
    }
    verifiedBindingDigest = bindingDigest;
    return Object.freeze({
      ok: true as const,
      requestId,
      delivery: "committed" as const,
      value: Object.freeze({ bindingDigest }),
    });
  };

  return Object.freeze({
    health: () => fetchHealth(),
    assertBindingDigest: (expectedDigest = options.expectedBindingDigest) =>
      checkBindingDigest(expectedDigest, createRequestId()),

    async listCore() {
      const response = await options.fetch(
        new Request(`${baseUrl}/discovery`, { method: "GET", headers: buildHeaders() }),
      );
      return (await response.json()) as HarnessEnvelope<{
        bindingDigest: string;
        totalOperations: number;
        operations: readonly HarnessDiscoverySummary[];
      }>;
    },

    async listAll() {
      const response = await options.fetch(
        new Request(`${baseUrl}/discovery?all=true`, { method: "GET", headers: buildHeaders() }),
      );
      return (await response.json()) as HarnessEnvelope<{
        bindingDigest: string;
        totalOperations: number;
        operations: readonly HarnessDiscoverySummary[];
      }>;
    },

    async search(query, searchOptions = {}) {
      const params = new URLSearchParams({ q: query });
      if (searchOptions.limit !== undefined) params.set("limit", String(searchOptions.limit));
      if (searchOptions.tag !== undefined) params.set("tag", searchOptions.tag);
      if (searchOptions.readOnly) params.set("readOnly", "true");
      const response = await options.fetch(
        new Request(`${baseUrl}/discovery?${params.toString()}`, {
          method: "GET",
          signal: searchOptions.signal,
          headers: buildHeaders(),
        }),
      );
      return (await response.json()) as HarnessEnvelope<{
        bindingDigest: string;
        totalOperations: number;
        operations: readonly HarnessDiscoverySummary[];
      }>;
    },

    async describe(name, describeOptions = {}) {
      const response = await options.fetch(
        new Request(`${baseUrl}/discovery/${encodeURIComponent(name)}`, {
          method: "GET",
          signal: describeOptions.signal,
          headers: buildHeaders(),
        }),
      );
      const result = (await response.json()) as HarnessEnvelope<HarnessDiscoveryDetail>;
      if (result.ok && (!isDiscoveryDetail(result.value) ||
          ![result.value.name, result.value.interactionId, result.value.alias].includes(name) ||
          (options.expectedBindingDigest && result.value.bindingDigest !== options.expectedBindingDigest))) {
        return errorEnvelope({
          code: "DISCOVERY_MISMATCH", disposition: "stale", retry: "refresh",
          message: "The discovery result does not match the requested operation and binding.",
        }, { requestId: result.requestId, delivery: "not_started" });
      }
      return result;
    },

    async invoke<Output = JsonValue>(
      operation: string,
      input?: JsonValue,
      invokeOptions: HarnessInvokeOptions = {},
    ) {
      const requestId = invokeOptions.requestId?.trim() || createRequestId();
      const { signal } = invokeOptions;
      const pin = options.expectedBindingDigest;
      if (signal?.aborted) throw new HarnessInvocationError(carrierFailure(requestId, false));
      if (pin && verifiedBindingDigest !== pin) {
        const pinCheck = await checkBindingDigest(pin, requestId, signal, invokeOptions.location).catch(() => {
          throw new HarnessInvocationError(carrierFailure(requestId, false));
        });
        if (!pinCheck.ok) {
          return pinCheck;
        }
      }
      if (signal?.aborted) throw new HarnessInvocationError(carrierFailure(requestId, false));

      const headers = buildHeaders({
        location: invokeOptions.location,
        requestId,
        contentType: "application/json; charset=utf-8",
      });
      if (pin !== undefined) headers.set(expectedBindingDigestHeader, pin);
      const request = new Request(`${baseUrl}/invoke`, {
        method: "POST",
        headers,
        signal,
        redirect: "error",
        body: JSON.stringify({
          requestId,
          operation,
          ...(invokeOptions.mode === undefined ? {} : { mode: invokeOptions.mode }),
          ...(input === undefined ? {} : { input }),
        }),
      });

      let response: Response;
      try {
        response = await options.fetch(request);
      } catch (error) {
        throw new HarnessInvocationError(transportFailure(error, requestId, true));
      }

      const envelope: unknown = await response.json().catch(() => undefined);
      if (!isHarnessEnvelope(envelope) || envelope.requestId !== requestId ||
          response.redirected || (envelope.ok && !response.ok)) {
        throw new HarnessInvocationError(carrierFailure(requestId, true));
      }
      return envelope as HarnessEnvelope<Output>;
    },

    async surfaceState<State = JsonValue>(
      stateOptions: Readonly<{ location?: string; requestId?: string; signal?: AbortSignal }> = {},
    ) {
      const response = await options.fetch(
        new Request(`${baseUrl}/surface/state`, {
          method: "GET",
          headers: buildHeaders({
            location: stateOptions.location,
            requestId: stateOptions.requestId,
          }),
          ...(stateOptions.signal === undefined ? {} : { signal: stateOptions.signal }),
        }),
      );
      return (await response.json()) as HarnessEnvelope<RevisionState<State>>;
    },

    async surfaceWait<State = JsonValue>(
      waitOptions: HarnessSurfaceWaitOptions = {},
    ) {
      const requestId = waitOptions.requestId ?? createRequestId();
      const response = await options.fetch(
        new Request(`${baseUrl}/surface/wait`, {
          method: "POST",
          headers: buildHeaders({
            location: waitOptions.location,
            requestId,
            contentType: "application/json; charset=utf-8",
          }),
          body: JSON.stringify({
            ...(waitOptions.afterRevision === undefined
              ? {}
              : { afterRevision: waitOptions.afterRevision }),
            ...(waitOptions.timeoutMs === undefined ? {} : { timeoutMs: waitOptions.timeoutMs }),
          }),
          ...(waitOptions.signal === undefined ? {} : { signal: waitOptions.signal }),
        }),
      );
      return (await response.json()) as HarnessEnvelope<RevisionState<State>>;
    },

    async openEventStream(streamOptions = {}) {
      const params = new URLSearchParams();
      if (streamOptions.location ?? options.location) {
        params.set("location", (streamOptions.location ?? options.location)!);
      }
      const query = params.toString();
      const url = `${baseUrl}/events${query ? `?${query}` : ""}`;
      return options.fetch(
        new Request(url, {
          method: "GET",
          headers: buildHeaders({
            location: streamOptions.location,
            lastEventId: streamOptions.cursor,
          }),
          ...(streamOptions.signal === undefined ? {} : { signal: streamOptions.signal }),
        }),
      );
    },
  });
}

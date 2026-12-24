import { hashJson, normalizeJson, type JsonValue, type Sha256Digest } from "@foxworth/boundary/program";
import { capabilitiesHeaderName, expectedBindingDigestHeader, locationHeaderName } from "./capabilities";
import { createHarnessClient, HarnessInvocationError, type HarnessClient, type HarnessClientOptions, type HarnessInvokeOptions } from "./client";
import { createRequestId, errorEnvelope, okEnvelope, type HarnessEnvelope, type HarnessFailureEnvelope } from "./envelopes";
import {
  count,
  isDecisionReceipt,
  nonempty,
  object,
  remotePath,
  type CoarsePresenceSnapshot,
  type RemoteCaptureInput,
  type RemoteCaptureReceipt,
  type RemoteDecisionInput,
  type RemoteDecisionReceipt,
  type RemoteEventPage,
  type RemoteProposalInspection,
} from "./remote-door-protocol";
import type { HarnessHealth } from "./server-types";
import { carrierFailure, isHarnessEnvelope, transportFailure } from "./transport-outcome";

export type RemoteDoorClientOptions = HarnessClientOptions & Readonly<{ basePath?: string }>;

export type RemoteDoorRequestOptions = Readonly<{
  requestId?: string;
  location?: string;
  signal?: AbortSignal;
}>;

export type RemoteDoorScopeOptions = RemoteDoorRequestOptions & Readonly<{ scope?: string }>;
export type RemoteDoorEventOptions = RemoteDoorScopeOptions & Readonly<{ cursor?: string }>;

export type RemoteDoorClient = Readonly<{
  health(): Promise<HarnessHealth | HarnessFailureEnvelope>;
  assertBindingDigest(expectedDigest?: string): Promise<HarnessEnvelope<Readonly<{ bindingDigest: string }>>>;
  presence(options?: RemoteDoorScopeOptions): Promise<HarnessEnvelope<CoarsePresenceSnapshot>>;
  getProposal(proposalId: string, options?: RemoteDoorScopeOptions): Promise<HarnessEnvelope<RemoteProposalInspection>>;
  decideProposal(proposalId: string, input: RemoteDecisionInput, options?: RemoteDoorScopeOptions): Promise<HarnessEnvelope<RemoteDecisionReceipt>>;
  submitCapture(input: RemoteCaptureInput, options?: RemoteDoorRequestOptions): Promise<HarnessEnvelope<RemoteCaptureReceipt>>;
  getCapture(captureId: string, options?: RemoteDoorScopeOptions): Promise<HarnessEnvelope<RemoteCaptureReceipt>>;
  pollEvents(options?: RemoteDoorEventOptions): Promise<HarnessEnvelope<RemoteEventPage>>;
  /** Returns a streaming Response on success, or a failure envelope. */
  openEventStream(options?: RemoteDoorEventOptions): Promise<Response | HarnessFailureEnvelope>;
  invoke: HarnessClient["invoke"];
}>;

type BoundHealth = HarnessHealth & Readonly<{ bindingDigest: string }>;

function isHealth(value: unknown): value is BoundHealth {
  if (!object(value) || value.ok !== true || !nonempty(value.app) || !nonempty(value.version) ||
      !count(value.protocolVersion) || !nonempty(value.epoch) || !count(value.revision) ||
      !nonempty(value.bindingDigest) || !object(value.capabilities)) return false;
  const caps = value.capabilities;
  return typeof caps.streaming === "boolean" && typeof caps.multimodal === "boolean" &&
    typeof caps.discovery === "boolean" && typeof caps.protocol === "boolean" && typeof caps.surface === "boolean";
}

function isFailureEnvelope(value: unknown): value is HarnessFailureEnvelope {
  return isHarnessEnvelope(value) && !value.ok;
}

function isCaptureReceipt(
  value: unknown,
  expectedCaptureId: string,
  expectedScope: string,
  expectedPayloadDigest: Sha256Digest,
): value is RemoteCaptureReceipt {
  if (
    !object(value) ||
    value.captureId !== expectedCaptureId ||
    value.scope !== expectedScope ||
    value.payloadDigest !== expectedPayloadDigest ||
    !nonempty(value.receivedAt) ||
    !nonempty(value.receiptDigest) ||
    typeof value.deduplicated !== "boolean"
  ) {
    return false;
  }
  try {
    const expectedReceiptDigest = hashJson("boundary.harness.remote-capture-receipt/v1", {
      captureId: value.captureId,
      scope: value.scope,
      payloadDigest: value.payloadDigest,
      receivedAt: value.receivedAt,
      ...(value.result === undefined ? {} : { result: normalizeJson(value.result as JsonValue) }),
    });
    return value.receiptDigest === expectedReceiptDigest;
  } catch {
    return false;
  }
}

/** A remote client over the host's chosen transport. Each request has one attempt. */
export function createRemoteDoorClient(options: RemoteDoorClientOptions): RemoteDoorClient {
  const baseUrl = (options.baseUrl ?? "http://harness.local").replace(/\/+$/u, "");
  const mount = remotePath(options.basePath);
  const locHeader = locationHeaderName(options.app);
  const capHeader = capabilitiesHeaderName(options.app);

  function makeRequest(
    path: string,
    { location, signal }: RemoteDoorRequestOptions,
    requestId: string,
    payload?: Record<string, unknown>,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Request {
    const headers = new Headers(options.headers);
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);
    const target = location ?? options.location;
    if (target) headers.set(locHeader, target);
    if (options.capabilities) headers.set(capHeader, JSON.stringify(options.capabilities));
    headers.set("x-request-id", requestId);
    if (extraHeaders) {
      for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
    }
    if (payload === undefined) {
      return new Request(`${baseUrl}${path}`, { headers, signal, redirect: "error" });
    }
    if (options.expectedBindingDigest !== undefined) {
      headers.set(expectedBindingDigestHeader, options.expectedBindingDigest);
    }
    headers.set("content-type", "application/json; charset=utf-8");
    return new Request(`${baseUrl}${path}`, {
      method: "POST",
      headers,
      signal,
      redirect: "error",
      body: JSON.stringify({ ...payload, requestId }),
    });
  }

  async function fetchResponse(request: Request, requestId: string): Promise<
    { ok: true; response: Response } | { ok: false; failure: HarnessFailureEnvelope }
  > {
    try {
      return { ok: true, response: await options.fetch(request) };
    } catch (error) {
      return { ok: false, failure: transportFailure(error, requestId, request.method === "POST") };
    }
  }

  async function receiveJson<T>(response: Response, requestId: string, valid: (value: unknown) => value is T): Promise<T | HarnessFailureEnvelope> {
    try {
      const value: unknown = await response.json();
      if (valid(value)) return value;
    } catch {
      // Missing or malformed acknowledgements convey no information about delivery.
    }
    return carrierFailure(requestId, true);
  }

  async function send<T>(request: Request, requestId: string): Promise<HarnessEnvelope<T>> {
    const fetched = await fetchResponse(request, requestId);
    if (!fetched.ok) return fetched.failure;
    return await receiveJson(fetched.response, requestId, isHarnessEnvelope) as HarnessEnvelope<T>;
  }

  async function fetchHealth(requestOptions: RemoteDoorRequestOptions, requestId: string): Promise<BoundHealth | HarnessFailureEnvelope> {
    const fetched = await fetchResponse(makeRequest("/health", requestOptions, requestId), requestId);
    return fetched.ok
      ? receiveJson(fetched.response, requestId, (value): value is BoundHealth | HarnessFailureEnvelope => isHealth(value) || isFailureEnvelope(value))
      : fetched.failure;
  }

  async function checkBinding(
    expectedDigest: string | undefined,
    requestOptions: RemoteDoorRequestOptions,
    requestId: string,
  ): Promise<HarnessEnvelope<Readonly<{ bindingDigest: string }>>> {
    const health = await fetchHealth(requestOptions, requestId);
    if (!health.ok) return health;
    if (expectedDigest !== undefined && health.bindingDigest !== expectedDigest) {
      return errorEnvelope({
        code: "BINDING_DIGEST_MISMATCH", disposition: "stale", message: "The live binding digest differs from the pinned digest.", retry: "refresh",
      }, { requestId, delivery: "not_started" });
    }
    return okEnvelope({ bindingDigest: health.bindingDigest }, { requestId });
  }

  async function beforeMutation(requestOptions: RemoteDoorRequestOptions, requestId: string): Promise<HarnessFailureEnvelope | undefined> {
    if (requestOptions.signal?.aborted) return carrierFailure(requestId, false);
    if (options.expectedBindingDigest === undefined) return undefined;
    const check = await checkBinding(options.expectedBindingDigest, requestOptions, requestId);
    // An unavailable health check leaves the mutation undispatched.
    if (!check.ok) return Object.freeze({ ...check, delivery: "not_started" });
    if (requestOptions.signal?.aborted) return carrierFailure(requestId, false);
    return undefined;
  }

  function query(path: string, requestOptions: RemoteDoorEventOptions): string {
    const params = new URLSearchParams();
    if (requestOptions.scope !== undefined) params.set("scope", requestOptions.scope);
    // Core grant authentication understands location, while the door checks the requested scope separately.
    const location = requestOptions.location ?? options.location ?? requestOptions.scope;
    if (location !== undefined) params.set("location", location);
    if (requestOptions.cursor !== undefined) params.set("cursor", requestOptions.cursor);
    const search = params.toString();
    return `${path}${search ? `?${search}` : ""}`;
  }

  function get<T>(path: string, requestOptions: RemoteDoorRequestOptions): Promise<HarnessEnvelope<T>> {
    const requestId = requestOptions.requestId ?? createRequestId();
    return send<T>(makeRequest(`${mount}${path}`, requestOptions, requestId), requestId);
  }

  async function post<T>(path: string, input: RemoteDecisionInput | RemoteCaptureInput, requestOptions: RemoteDoorRequestOptions): Promise<HarnessEnvelope<T>> {
    const requestId = input.requestId ?? requestOptions.requestId ?? createRequestId();
    const blocked = await beforeMutation(requestOptions, requestId);
    if (blocked) return blocked;
    return send<T>(makeRequest(`${mount}${path}`, requestOptions, requestId, input), requestId);
  }

  return Object.freeze({
    health: () => fetchHealth({}, createRequestId()),
    assertBindingDigest: (expectedDigest = options.expectedBindingDigest) => checkBinding(expectedDigest, {}, createRequestId()),
    presence: (requestOptions = {}) => get<CoarsePresenceSnapshot>(query("/presence", requestOptions), requestOptions),
    getProposal: (id, requestOptions = {}) => get<RemoteProposalInspection>(query(`/proposals/${encodeURIComponent(id)}`, requestOptions), requestOptions),
    decideProposal: async (id, input, requestOptions = {}) => {
      const requestId = input.requestId ?? requestOptions.requestId ?? createRequestId();
      const result = await post<RemoteDecisionReceipt>(
        query(`/proposals/${encodeURIComponent(id)}/decide`, requestOptions),
        { ...input, requestId },
        requestOptions,
      );
      if (result.ok && !isDecisionReceipt(result.value, id, input.proposalDigest, input.decision)) {
        return carrierFailure(requestId, true);
      }
      return result;
    },
    submitCapture: async (input, requestOptions = {}) => {
      const requestId = input.requestId ?? requestOptions.requestId ?? createRequestId();
      let expectedPayloadDigest: Sha256Digest;
      try {
        expectedPayloadDigest = hashJson("boundary.harness.remote-capture/v1", {
          captureId: input.captureId,
          scope: input.scope,
          capturedAt: input.capturedAt,
          payload: normalizeJson(input.payload),
        });
      } catch {
        return errorEnvelope(
          {
            code: "REMOTE_INVALID_BODY",
            disposition: "validation",
            message: "The capture payload is not valid JSON.",
            retry: "after-correction",
          },
          { requestId, delivery: "not_started" },
        );
      }
      const result = await post<RemoteCaptureReceipt>("/captures", { ...input, requestId }, {
        ...requestOptions,
        location: requestOptions.location ?? options.location ?? input.scope,
      });
      if (result.ok && !isCaptureReceipt(result.value, input.captureId, input.scope, expectedPayloadDigest)) {
        return carrierFailure(requestId, true);
      }
      return result;
    },
    getCapture: (id, requestOptions = {}) => get<RemoteCaptureReceipt>(query(`/captures/${encodeURIComponent(id)}`, requestOptions), requestOptions),
    pollEvents: (requestOptions = {}) => get<RemoteEventPage>(query("/events/poll", requestOptions), requestOptions),
    async openEventStream(requestOptions = {}) {
      const requestId = requestOptions.requestId ?? createRequestId();
      const request = makeRequest(
        `${mount}${query("/events", requestOptions)}`,
        requestOptions,
        requestId,
        undefined,
        {
          accept: "text/event-stream",
          ...(requestOptions.cursor === undefined ? {} : { "last-event-id": requestOptions.cursor }),
        },
      );
      const fetched = await fetchResponse(request, requestId);
      if (!fetched.ok) return fetched.failure;
      const { response } = fetched;
      if (response.ok && response.body && response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/event-stream") return response;
      return receiveJson(response, requestId, isFailureEnvelope);
    },
    async invoke<Output = JsonValue>(operation: string, input?: JsonValue, invokeOptions: HarnessInvokeOptions = {}) {
      // A fresh client preserves this door's per-mutation health check.
      try {
        return await createHarnessClient(options).invoke<Output>(operation, input, invokeOptions);
      } catch (error) {
        if (error instanceof HarnessInvocationError) return error.envelope;
        throw error;
      }
    },
  } satisfies RemoteDoorClient);
}

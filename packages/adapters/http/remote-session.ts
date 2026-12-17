import type { InteractionMode, JsonValue, ProjectionBindingManifest } from "@foxworth/boundary/program";
import { normalizeJson, validateSchemaValue } from "@foxworth/boundary/program";
import {
  createHandoffInvocation,
  validateHandoffInvocation,
  validateHandoffResponse,
  validateProjectionBindingManifest,
  type HandoffInvocation,
  type HandoffOutcome,
} from "@foxworth/boundary/handoff";
import { RemoteProtocolRejection } from "@foxworth/boundary/handoff";
import { AdapterError } from "@foxworth/boundary/handoff";
import type { FetchTransportOptions } from "./protocol";
import { responseJson } from "./response-json";

export type RemoteSessionFailureCode =
  | "CLIENT_CLOSED"
  | "CALL_DETACHED"
  | "STALE_CONNECTION"
  | "DISCOVERY_UNAVAILABLE"
  | "INVALID_DISCOVERY"
  | "INTERACTION_NOT_EXPOSED"
  | "CONTRACT_MISMATCH"
  | "INPUT_SCHEMA_MISMATCH"
  | "OUTCOME_UNAVAILABLE";

export type SessionFailure =
  | Readonly<{
      code: Exclude<RemoteSessionFailureCode, "OUTCOME_UNAVAILABLE">;
      dispatched: false;
      certainty: "not-started";
    }>
  | Readonly<{
      code: "OUTCOME_UNAVAILABLE";
      dispatched: true;
      certainty: "unknown";
      phase: "transport" | "response";
      invocation: Omit<HandoffInvocation, "input">;
    }>;

export class RemoteSessionError extends Error {
  readonly failure: SessionFailure;

  constructor(failure: SessionFailure) {
    super(failure.code === "OUTCOME_UNAVAILABLE"
      ? "The remote invocation outcome is unavailable. Do not retry automatically."
      : `The remote session could not continue: ${failure.code}.`);
    this.name = "RemoteSessionError";
    this.failure = failure;
  }
}

export type SessionOptions = FetchTransportOptions & Readonly<{
  expectedInstallationId: string;
  maxAgeMs: number;
  clock?: () => number;
  signal?: AbortSignal;
}>;

export type WaitOptions = Readonly<{ signal?: AbortSignal }>;

export type RemoteSessionSelection = Readonly<{
  interactionId: string;
  mode: InteractionMode;
  expectedContractDigest?: HandoffInvocation["expectedContractDigest"];
}>;

export interface RemoteSession {
  inspect(options?: WaitOptions & Readonly<{ refresh?: boolean }>): Promise<ProjectionBindingManifest>;
  invoke(selection: RemoteSessionSelection, input: HandoffInvocation["input"], options?: WaitOptions): Promise<HandoffOutcome>;
  close(): void;
}

function localFailure(code: Exclude<RemoteSessionFailureCode, "OUTCOME_UNAVAILABLE">): RemoteSessionError {
  return new RemoteSessionError({ code, dispatched: false, certainty: "not-started" });
}

function invocationPins(invocation: HandoffInvocation): Omit<HandoffInvocation, "input"> {
  const { input: _input, ...pins } = invocation;
  return Object.freeze(pins);
}

function detached<T>(promise: Promise<T>, signal: AbortSignal | undefined, onAbort: () => void): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort();
    return Promise.reject(localFailure("CALL_DETACHED"));
  }
  return new Promise<T>((resolve, reject) => {
    const finish = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      onAbort();
      finish();
      reject(localFailure("CALL_DETACHED"));
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => { finish(); resolve(value); },
      (error: unknown) => { finish(); reject(error); },
    );
  });
}

/** A checked, installation-fenced HTTP session for one remote Binding. */
export function createRemoteSession(options: SessionOptions): RemoteSession {
  if (!options || typeof options.baseUrl !== "string" || !options.baseUrl.replace(/\/+$/u, "")) {
    throw new AdapterError("INVALID_DECLARATION", "createRemoteSession.baseUrl", "baseUrl is required");
  }
  if (typeof options.expectedInstallationId !== "string" || !options.expectedInstallationId.trim()) {
    throw new AdapterError("INVALID_DECLARATION", "createRemoteSession.expectedInstallationId", "expectedInstallationId is required");
  }
  if (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0) {
    throw new AdapterError("INVALID_DECLARATION", "createRemoteSession.maxAgeMs", "maxAgeMs must be a finite non-negative number");
  }
  const fetcher = options.fetch ?? globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new AdapterError("INVALID_DECLARATION", "createRemoteSession.fetch", "fetch is unavailable");
  }
  const base = options.baseUrl.replace(/\/+$/u, "");
  const expectedInstallationId = options.expectedInstallationId;
  const maxAgeMs = options.maxAgeMs;
  const baseHeaders = new Headers(options.headers);
  const sessionSignal = options.signal;
  const clock = options.clock ?? Date.now;
  const lifetime = new AbortController();
  let closed = false;
  let stale = false;
  let cached: { manifest: ProjectionBindingManifest; etag: string; at: number } | undefined;
  let discovery: Promise<ProjectionBindingManifest> | undefined;


  const sessionDetached = () => localFailure(closed ? "CLIENT_CLOSED" : "STALE_CONNECTION");
  const ensureUsable = () => {
    if (closed) throw localFailure("CLIENT_CLOSED");
    if (stale || sessionSignal?.aborted) {
      cached = undefined;
      throw localFailure("STALE_CONNECTION");
    }
  };

  const load = async (refresh: boolean): Promise<ProjectionBindingManifest> => {
    ensureUsable();
    const now = clock();
    if (discovery) return discovery;
    if (!refresh && cached && now >= cached.at && now - cached.at < maxAgeMs) return cached.manifest;
    const task = (async () => {
      const headers = new Headers(baseHeaders);
      if (cached?.etag) headers.set("if-none-match", cached.etag);
      try {
        const request = (async () => {
          const response = await fetcher(`${base}/manifest`, {
            method: "GET",
            headers,
            signal: lifetime.signal,
          });
          if (closed || stale || sessionSignal?.aborted) throw sessionDetached();
          if (response.status === 304) {
            if (!cached) throw localFailure("INVALID_DISCOVERY");
            const responseEtag = response.headers.get("etag");
            if (responseEtag !== null && responseEtag !== cached.etag) throw localFailure("INVALID_DISCOVERY");
            cached = { ...cached, at: clock() };
            return cached.manifest;
          }
          if (!response.ok) throw localFailure("DISCOVERY_UNAVAILABLE");
          let manifest: ProjectionBindingManifest;
          try {
            manifest = validateProjectionBindingManifest(await response.json());
          } catch {
            throw localFailure("INVALID_DISCOVERY");
          }
          if (closed || stale || sessionSignal?.aborted) throw sessionDetached();
          if (manifest.installationId !== expectedInstallationId) {
            stale = true;
            cached = undefined;
            throw localFailure("STALE_CONNECTION");
          }
          cached = { manifest, etag: response.headers.get("etag") ?? `"${manifest.bindingDigest}"`, at: clock() };
          return manifest;
        })();
        let rejectDetached!: (error: RemoteSessionError) => void;
        const detachedRequest = new Promise<never>((_, reject) => { rejectDetached = reject; });
        const onLifetimeAbort = () => rejectDetached(sessionDetached());
        lifetime.signal.addEventListener("abort", onLifetimeAbort, { once: true });
        try {
          return await Promise.race([request, detachedRequest]);
        } finally {
          lifetime.signal.removeEventListener("abort", onLifetimeAbort);
        }
      } catch (error) {
        if (error instanceof RemoteSessionError) throw error;
        if (closed) throw localFailure("CLIENT_CLOSED");
        throw localFailure("DISCOVERY_UNAVAILABLE");
      }
    })();
    discovery = task;
    try {
      return await task;
    } finally {
      if (discovery === task) discovery = undefined;
    }
  };

  const inspect = (inspectOptions: WaitOptions & Readonly<{ refresh?: boolean }> = {}) => {
    if (inspectOptions.signal?.aborted) return Promise.reject(localFailure("CALL_DETACHED"));
    const task = load(inspectOptions.refresh === true);
    return detached(task, inspectOptions.signal, () => undefined);
  };

  const invoke = async (
    selection: RemoteSessionSelection,
    inputValue: JsonValue,
    callOptions: WaitOptions = {},
  ): Promise<HandoffOutcome> => {
    ensureUsable();
    if (callOptions.signal?.aborted) throw localFailure("CALL_DETACHED");
    const selected = Object.freeze({
      interactionId: selection?.interactionId,
      mode: selection?.mode,
      ...(selection?.expectedContractDigest === undefined ? {} : { expectedContractDigest: selection.expectedContractDigest }),
    });
    let input: JsonValue;
    try {
      input = normalizeJson(inputValue, "invocation.input");
    } catch {
      throw localFailure("INPUT_SCHEMA_MISMATCH");
    }
    const manifest = await detached(load(false), callOptions.signal, () => undefined);
    ensureUsable();
    const interaction = manifest.interactions.find((entry) =>
      entry.interactionId === selected.interactionId && entry.mode === selected.mode);
    if (!interaction) throw localFailure("INTERACTION_NOT_EXPOSED");
    if (selected.expectedContractDigest !== undefined && selected.expectedContractDigest !== interaction.expectedContractDigest) {
      throw localFailure("CONTRACT_MISMATCH");
    }
    const expected = manifest.expectedProgram.interactions.find((entry) => entry.contractDigest === interaction.expectedContractDigest);
    const actual = manifest.actualProgram.interactions.find((entry) => entry.contractDigest === interaction.actualContractDigest);
    if (!expected || !actual) throw localFailure("INVALID_DISCOVERY");
    if (validateSchemaValue(expected.contract.inputSchema, input).length || validateSchemaValue(actual.contract.inputSchema, input).length) {
      throw localFailure("INPUT_SCHEMA_MISMATCH");
    }
    let invocation: HandoffInvocation;
    try {
      invocation = validateHandoffInvocation(await createHandoffInvocation(
        manifest,
        interaction.interactionId,
        interaction.mode,
        input,
      ));
    } catch {
      throw localFailure("INPUT_SCHEMA_MISMATCH");
    }
    ensureUsable();
    if (callOptions.signal?.aborted) throw localFailure("CALL_DETACHED");
    const controller = new AbortController();

    const abortTransport = () => controller.abort();
    lifetime.signal.addEventListener("abort", abortTransport, { once: true });
    const onCallAbort = () => controller.abort();
    callOptions.signal?.addEventListener("abort", onCallAbort, { once: true });
    const unknown = (phase: "transport" | "response") => new RemoteSessionError({
      code: "OUTCOME_UNAVAILABLE",
      dispatched: true,
      certainty: "unknown",
      phase,
      invocation: invocationPins(invocation),
    });
    try {
      ensureUsable();
      if (callOptions.signal?.aborted) throw localFailure("CALL_DETACHED");
      let responseReceived = false;
      let abortReject: ((error: RemoteSessionError) => void) | undefined;
      const aborted = new Promise<never>((_, reject) => { abortReject = reject; });
      const onDetached = () => abortReject?.(unknown(responseReceived ? "response" : "transport"));
      lifetime.signal.addEventListener("abort", onDetached, { once: true });
      callOptions.signal?.addEventListener("abort", onDetached, { once: true });
      const operation = (async (): Promise<HandoffOutcome> => {
        let response: Response;
        try {
          const headers = new Headers(baseHeaders);
          headers.set("content-type", "application/json");
          response = await fetcher(`${base}/invoke`, {
            method: "POST",
            headers,
            body: JSON.stringify(invocation),
            signal: controller.signal,
          });
          responseReceived = true;
        } catch {
          throw unknown("transport");
        }
        try {
          const value = await responseJson(response, "remoteSession.invoke", true);
          return await validateHandoffResponse(manifest, invocation, value);
        } catch (error) {
          if (error instanceof RemoteProtocolRejection || error instanceof RemoteSessionError) throw error;
          throw unknown("response");
        }
      })();
      try {
        return await Promise.race([operation, aborted]);
      } finally {
        lifetime.signal.removeEventListener("abort", onDetached);
        callOptions.signal?.removeEventListener("abort", onDetached);
      }
    } finally {

      lifetime.signal.removeEventListener("abort", abortTransport);
      callOptions.signal?.removeEventListener("abort", onCallAbort);
    }
  };

  const invalidate = () => {
    stale = true;
    cached = undefined;
    lifetime.abort();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    sessionSignal?.removeEventListener("abort", invalidate);
    cached = undefined;
    lifetime.abort();
  };
  sessionSignal?.addEventListener("abort", invalidate, { once: true });

  return Object.freeze({ inspect, invoke, close });
}

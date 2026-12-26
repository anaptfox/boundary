import {
  normalizeJson,
  validateSchemaValue,
  type InteractionMode,
  type JsonValue,
  type ProjectionBindingManifest,
} from "@foxworth/boundary/program";
import {
  AdapterError,
  createHandoffInvocation,
  RemoteInvocationError,
  RemoteProtocolRejection,
  validateHandoffInvocation,
  validateHandoffResponse,
  validateProjectionBindingManifest,
  validateHandoffLimits,
  type HandoffLimits,
  type HandoffInvocation,
  type HandoffOutcome,
  type HandoffRequestMeta,
} from "@foxworth/boundary/handoff";
import { normalizeInspectResult, type ClientInspectOptions, type ClientTransport } from "./transport";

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
      invocation: Omit<HandoffInvocation, "input" | "requestMeta">;
    }>;

export class RemoteSessionError extends Error {
  readonly failure: SessionFailure;

  constructor(failure: SessionFailure) {
    super(
      failure.code === "OUTCOME_UNAVAILABLE"
        ? "The remote invocation outcome is unavailable. Do not retry automatically."
        : `The remote session could not continue: ${failure.code}.`,
    );
    this.name = "RemoteSessionError";
    this.failure = failure;
  }
}

export type RemoteSessionOptions = Readonly<{
  transport: ClientTransport;
  /** Discovery only. Invocation and outcome validation retain their own bounds. */
  manifestLimits?: Partial<HandoffLimits>;
  expectedInstallationId: string;
  maxAgeMs: number;
  clock?: () => number;
  signal?: AbortSignal;
  closeTransport?: boolean;
}>;

export type WaitOptions = Readonly<{ signal?: AbortSignal }>;

export type RemoteSessionInvokeOptions = WaitOptions & Readonly<{ requestMeta?: HandoffRequestMeta }>;

export type RemoteSessionSelection = Readonly<{
  interactionId: string;
  mode: InteractionMode;
  expectedContractDigest?: HandoffInvocation["expectedContractDigest"];
  requestMeta?: HandoffRequestMeta;
}>;

export interface RemoteSession {
  inspect(
    options?: WaitOptions & Readonly<{ refresh?: boolean }>,
  ): Promise<ProjectionBindingManifest>;
  invoke(
    selection: RemoteSessionSelection,
    input: HandoffInvocation["input"],
    options?: RemoteSessionInvokeOptions,
  ): Promise<HandoffOutcome>;
  close(): void;
}

function localFailure(
  code: Exclude<RemoteSessionFailureCode, "OUTCOME_UNAVAILABLE">,
): RemoteSessionError {
  return new RemoteSessionError({
    code,
    dispatched: false,
    certainty: "not-started",
  });
}

function invocationPins(
  invocation: HandoffInvocation,
): Omit<HandoffInvocation, "input" | "requestMeta"> {
  const { input: _input, requestMeta: _requestMeta, ...pins } = invocation;
  return Object.freeze(pins);
}

function detached<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => void,
): Promise<T> {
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
      (value) => {
        finish();
        resolve(value);
      },
      (error: unknown) => {
        finish();
        reject(error);
      },
    );
  });
}

/**
 * Transport-neutral checked, installation-fenced session for any `ClientTransport`
 * (HTTP, Binary Frame, Mailbox, Waist, Electron IPC).
 */
export function createRemoteSession(
  options: RemoteSessionOptions,
): RemoteSession {
  if (
    !options ||
    !options.transport ||
    typeof options.transport !== "object" ||
    typeof options.transport.inspect !== "function" ||
    typeof options.transport.invoke !== "function"
  ) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createRemoteSession.transport",
      "transport must provide inspect() and invoke()",
    );
  }
  if (
    typeof options.expectedInstallationId !== "string" ||
    !options.expectedInstallationId.trim()
  ) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createRemoteSession.expectedInstallationId",
      "expectedInstallationId is required",
    );
  }
  if (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createRemoteSession.maxAgeMs",
      "maxAgeMs must be a finite non-negative number",
    );
  }

  const transport = options.transport;
  const manifestLimits = options.manifestLimits === undefined ? undefined : validateHandoffLimits(options.manifestLimits);
  const expectedInstallationId = options.expectedInstallationId;
  const maxAgeMs = options.maxAgeMs;
  const sessionSignal = options.signal;
  const clock = options.clock ?? Date.now;
  const closeTransport = options.closeTransport === true;
  const lifetime = new AbortController();

  let closed = false;
  let stale = false;
  let cached:
    | { manifest: ProjectionBindingManifest; etag: string; at: number }
    | undefined;
  let discovery: Promise<ProjectionBindingManifest> | undefined;

  const sessionDetached = () =>
    localFailure(closed ? "CLIENT_CLOSED" : "STALE_CONNECTION");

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
    if (!refresh && cached && now >= cached.at && now - cached.at < maxAgeMs) {
      return cached.manifest;
    }

    const task = (async () => {
      try {
        const request = (async () => {
          const inspectOptions: ClientInspectOptions = {
            ...(cached?.etag === undefined ? {} : { ifNoneMatch: cached.etag }),
            signal: lifetime.signal,
          };
          const raw = await transport.inspect(inspectOptions);
          if (closed || stale || sessionSignal?.aborted) throw sessionDetached();

          const normalized = normalizeInspectResult(raw);
          if (normalized.notModified) {
            if (!cached) throw localFailure("INVALID_DISCOVERY");
            if (
              normalized.etag !== undefined &&
              normalized.etag !== cached.etag
            ) {
              throw localFailure("INVALID_DISCOVERY");
            }
            cached = { ...cached, at: clock() };
            return cached.manifest;
          }

          let manifest: ProjectionBindingManifest;
          try {
            manifest = validateProjectionBindingManifest(normalized.manifest, manifestLimits);
          } catch {
            throw localFailure("INVALID_DISCOVERY");
          }
          if (closed || stale || sessionSignal?.aborted) throw sessionDetached();
          if (manifest.installationId !== expectedInstallationId) {
            stale = true;
            cached = undefined;
            throw localFailure("STALE_CONNECTION");
          }
          cached = {
            manifest,
            etag: normalized.etag ?? `"${manifest.bindingDigest}"`,
            at: clock(),
          };
          return manifest;
        })();

        let rejectDetached!: (error: RemoteSessionError) => void;
        const detachedRequest = new Promise<never>((_, reject) => {
          rejectDetached = reject;
        });
        const onLifetimeAbort = () => rejectDetached(sessionDetached());
        lifetime.signal.addEventListener("abort", onLifetimeAbort, {
          once: true,
        });
        try {
          return await Promise.race([request, detachedRequest]);
        } finally {
          lifetime.signal.removeEventListener("abort", onLifetimeAbort);
        }
      } catch (error) {
        if (error instanceof RemoteSessionError) throw error;
        if (closed) throw localFailure("CLIENT_CLOSED");
        if (stale || sessionSignal?.aborted) {
          throw localFailure("STALE_CONNECTION");
        }
        // The host answered and said why. That is more use than "unavailable".
        if (error instanceof RemoteProtocolRejection) throw error;
        if (error instanceof AdapterError && error.code === "INVALID_RESPONSE") {
          throw localFailure("INVALID_DISCOVERY");
        }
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

  const inspect = (
    inspectOptions: WaitOptions & Readonly<{ refresh?: boolean }> = {},
  ) => {
    if (inspectOptions.signal?.aborted) {
      return Promise.reject(localFailure("CALL_DETACHED"));
    }
    const task = load(inspectOptions.refresh === true);
    return detached(task, inspectOptions.signal, () => undefined);
  };

  const invoke = async (
    selection: RemoteSessionSelection,
    inputValue: JsonValue,
    callOptions: RemoteSessionInvokeOptions = {},
  ): Promise<HandoffOutcome> => {
    ensureUsable();
    if (callOptions.signal?.aborted) throw localFailure("CALL_DETACHED");
    const rawRequestMeta = callOptions.requestMeta ?? selection?.requestMeta;
    const selected = Object.freeze({
      interactionId: selection?.interactionId,
      mode: selection?.mode,
      ...(selection?.expectedContractDigest === undefined
        ? {}
        : { expectedContractDigest: selection.expectedContractDigest }),
    });

    let input: JsonValue;
    try {
      input = normalizeJson(inputValue, "invocation.input");
    } catch {
      throw localFailure("INPUT_SCHEMA_MISMATCH");
    }

    let requestMeta: HandoffRequestMeta | undefined;
    if (rawRequestMeta !== undefined) {
      if (selected.mode !== "request") {
        throw localFailure("INPUT_SCHEMA_MISMATCH");
      }
      try {
        requestMeta = normalizeJson(
          rawRequestMeta,
          "invocation.requestMeta",
        ) as HandoffRequestMeta;
      } catch {
        throw localFailure("INPUT_SCHEMA_MISMATCH");
      }
    }

    const manifest = await detached(
      load(false),
      callOptions.signal,
      () => undefined,
    );
    ensureUsable();

    const interaction = manifest.interactions.find(
      (entry) =>
        entry.interactionId === selected.interactionId &&
        entry.mode === selected.mode,
    );
    if (!interaction) throw localFailure("INTERACTION_NOT_EXPOSED");
    if (
      selected.expectedContractDigest !== undefined &&
      selected.expectedContractDigest !== interaction.expectedContractDigest
    ) {
      throw localFailure("CONTRACT_MISMATCH");
    }

    const expected = manifest.expectedProgram.interactions.find(
      (entry) => entry.contractDigest === interaction.expectedContractDigest,
    );
    const actual = manifest.actualProgram.interactions.find(
      (entry) => entry.contractDigest === interaction.actualContractDigest,
    );
    if (!expected || !actual) throw localFailure("INVALID_DISCOVERY");
    if (
      validateSchemaValue(expected.contract.inputSchema, input).length ||
      validateSchemaValue(actual.contract.inputSchema, input).length
    ) {
      throw localFailure("INPUT_SCHEMA_MISMATCH");
    }

    let invocation: HandoffInvocation;
    try {
      invocation = validateHandoffInvocation(
        await createHandoffInvocation(
          manifest,
          interaction.interactionId,
          interaction.mode,
          input,
          undefined,
          requestMeta === undefined ? undefined : { requestMeta },
        ),
      );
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

    const unknown = (phase: "transport" | "response") =>
      new RemoteSessionError({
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
      const aborted = new Promise<never>((_, reject) => {
        abortReject = reject;
      });
      const onDetached = () =>
        abortReject?.(unknown(responseReceived ? "response" : "transport"));
      lifetime.signal.addEventListener("abort", onDetached, { once: true });
      callOptions.signal?.addEventListener("abort", onDetached, { once: true });

      const operation = (async (): Promise<HandoffOutcome> => {
        let rawOutcome: unknown;
        try {
          rawOutcome = await transport.invoke(invocation, {
            signal: controller.signal,
          });
          responseReceived = true;
        } catch (error) {
          if (
            error instanceof RemoteProtocolRejection ||
            error instanceof RemoteSessionError
          ) {
            throw error;
          }
          if (error instanceof RemoteInvocationError) {
            throw unknown(error.phase);
          }
          if (
            error instanceof AdapterError &&
            error.code === "INVALID_RESPONSE"
          ) {
            throw unknown("response");
          }
          throw unknown("transport");
        }
        try {
          return await validateHandoffResponse(manifest, invocation, rawOutcome);
        } catch (error) {
          if (
            error instanceof RemoteProtocolRejection ||
            error instanceof RemoteSessionError
          ) {
            throw error;
          }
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
    if (closeTransport) {
      transport.close?.();
    }
  };

  sessionSignal?.addEventListener("abort", invalidate, { once: true });

  return Object.freeze({ inspect, invoke, close });
}

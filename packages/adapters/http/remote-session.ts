import { AdapterError } from "@foxworth/boundary/handoff";
import {
  createRemoteSession as createClientRemoteSession,
  RemoteSessionError,
  type RemoteSession,
  type RemoteSessionOptions,
  type RemoteSessionFailureCode,
  type RemoteSessionInvokeOptions,
  type RemoteSessionSelection,
  type SessionFailure,
  type WaitOptions,
} from "@foxworth/boundary/client";
import { fetchTransport, type FetchTransportOptions } from "./protocol";

export {
  RemoteSessionError,
  type RemoteSession,
  type RemoteSessionFailureCode,
  type RemoteSessionInvokeOptions,
  type RemoteSessionSelection,
  type SessionFailure,
  type WaitOptions,
};

export type SessionOptions = FetchTransportOptions &
  Readonly<{
    manifestLimits?: RemoteSessionOptions["manifestLimits"];
    expectedInstallationId: string;
    maxAgeMs: number;
    clock?: () => number;
    signal?: AbortSignal;
  }>;

/** A checked, installation-fenced HTTP session for one remote Binding. */
export function createRemoteSession(options: SessionOptions): RemoteSession {
  if (
    !options ||
    typeof options.baseUrl !== "string" ||
    !options.baseUrl.replace(/\/+$/u, "")
  ) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createRemoteSession.baseUrl",
      "baseUrl is required",
    );
  }
  const transport = fetchTransport({
    baseUrl: options.baseUrl,
    fetch: options.fetch,
    headers: options.headers,
  });
  return createClientRemoteSession({
    transport,
    manifestLimits: options.manifestLimits,
    expectedInstallationId: options.expectedInstallationId,
    maxAgeMs: options.maxAgeMs,
    clock: options.clock,
    signal: options.signal,
    closeTransport: true,
  });
}

import {
  AdapterError,
  RemoteProtocolRejection,
  validateHandoffOutcome,
} from "@foxworth/boundary/handoff";

/** Shared HTTP response framing for the existing transport and remote sessions. */
export async function responseJson(
  response: Response,
  path: string,
  acceptOutcome = false,
): Promise<unknown> {
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new AdapterError("TRANSPORT_FAILURE", path, "transport returned invalid JSON");
  }
  if (!response.ok) {
    if (acceptOutcome) {
      try {
        return validateHandoffOutcome(value);
      } catch {
        // Fall through to the sanitized transport diagnostic below.
      }
    }
    const remote = value && typeof value === "object" && "error" in value
      ? (value as { error?: { kind?: unknown; code?: unknown; path?: unknown } }).error
      : undefined;
    if (
      acceptOutcome &&
      (response.status === 400 || response.status === 409) &&
      remote?.kind === "protocol" &&
      typeof remote.code === "string" &&
      typeof remote.path === "string"
    ) {
      throw new RemoteProtocolRejection(response.status, remote.code, remote.path);
    }
    throw new AdapterError(
      response.status === 409 ? "STALE_BINDING" : "TRANSPORT_FAILURE",
      path,
      typeof remote?.code === "string" ? `remote rejected the request: ${remote.code}` : `transport returned HTTP ${response.status}`,
    );
  }
  return value;
}

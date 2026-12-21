import {
  AdapterError,
  RemoteInvocationError,
  RemoteProtocolRejection,
  validateHandoffOutcome,
  type HandoffValidationIssue,
  type ProtocolRejectionHttpStatus,
} from "@foxworth/boundary/handoff";

function isProtocolRejectionHttpStatus(status: number): status is ProtocolRejectionHttpStatus {
  return status === 400 || status === 401 || status === 403 || status === 404 ||
    status === 409 || status === 413 || status === 429;
}

function parseIssues(raw: unknown): readonly HandoffValidationIssue[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const parsed: HandoffValidationIssue[] = [];
  for (const entry of raw) {
    if (
      entry !== null &&
      typeof entry === "object" &&
      typeof (entry as { path?: unknown }).path === "string" &&
      typeof (entry as { message?: unknown }).message === "string"
    ) {
      parsed.push({
        path: (entry as { path: string }).path,
        message: (entry as { message: string }).message,
      });
    } else {
      return undefined;
    }
  }
  return parsed;
}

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
    throw new AdapterError(
      acceptOutcome ? "INVALID_RESPONSE" : "TRANSPORT_FAILURE",
      path,
      "transport returned invalid JSON",
    );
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
      ? (value as {
          error?: {
            kind?: unknown;
            code?: unknown;
            path?: unknown;
            issues?: unknown;
          };
        }).error
      : undefined;
    if (
      acceptOutcome &&
      isProtocolRejectionHttpStatus(response.status) &&
      remote?.kind === "protocol" &&
      typeof remote.code === "string" &&
      remote.code.length > 0 &&
      typeof remote.path === "string" &&
      remote.path.length > 0
    ) {
      const issues = parseIssues(remote.issues);
      throw new RemoteProtocolRejection({
        code: remote.code,
        path: remote.path,
        ...(issues === undefined ? {} : { issues }),
        httpStatus: response.status,
      });
    }
    const detail = typeof remote?.code === "string"
      ? `remote rejected the request: ${remote.code}`
      : `transport returned HTTP ${response.status}`;
    if (acceptOutcome) {
      throw new RemoteInvocationError("response", detail);
    }
    throw new AdapterError(
      response.status === 409 ? "STALE_BINDING" : "TRANSPORT_FAILURE",
      path,
      detail,
    );
  }
  return value;
}

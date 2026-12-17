import {
  AdapterError,
  RemoteProtocolRejection,
  validateHandoffOutcome,
  type HandoffValidationIssue,
} from "@foxworth/boundary/handoff";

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
      (response.status === 400 || response.status === 409) &&
      remote?.kind === "protocol" &&
      typeof remote.code === "string" &&
      typeof remote.path === "string"
    ) {
      const issues = parseIssues(remote.issues);
      throw new RemoteProtocolRejection({
        code: remote.code,
        path: remote.path,
        ...(issues === undefined ? {} : { issues }),
        httpStatus: response.status,
      });
    }
    throw new AdapterError(
      response.status === 409 ? "STALE_BINDING" : "TRANSPORT_FAILURE",
      path,
      typeof remote?.code === "string"
        ? `remote rejected the request: ${remote.code}`
        : `transport returned HTTP ${response.status}`,
    );
  }
  return value;
}

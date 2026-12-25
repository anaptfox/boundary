import { jsonResponse, statusForEnvelope } from "./capabilities";
import { errorEnvelope, type HarnessEnvelope, type HarnessErrorDisposition } from "./envelopes";
import type { HarnessRequestContext } from "./server-types";

export function respond<T>(envelope: HarnessEnvelope<T>, status = statusForEnvelope(envelope)): Response {
  return jsonResponse(envelope, status, { "cache-control": "no-store", "x-request-id": envelope.requestId });
}

export function refusal(
  requestId: string,
  status: number,
  code: string,
  message: string,
  disposition: HarnessErrorDisposition,
  delivery: "not_started" | "unknown" = "not_started",
): Response {
  return respond(errorEnvelope({ code, message, disposition, retry: "never" }, { requestId, delivery }), status);
}

export function scopeDenied(info: HarnessRequestContext): Response {
  return refusal(info.requestId, 403, "REMOTE_SCOPE_DENIED", "The caller cannot access the requested remote scope.", "policy_deny");
}

export function invalidBody(requestId: string): Response {
  return refusal(requestId, 400, "REMOTE_INVALID_BODY", "The request body is invalid.", "validation");
}

export function payloadTooLarge(requestId: string): Response {
  return refusal(requestId, 413, "PAYLOAD_TOO_LARGE", "The request body is too large.", "validation");
}

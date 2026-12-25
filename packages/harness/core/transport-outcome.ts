import { errorEnvelope, type HarnessEnvelope, type HarnessFailureEnvelope } from "./envelopes";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const failureDeliveries = ["not_started", "not_completed", "committed", "awaiting_confirmation", "unknown"];
const errorDispositions = ["policy_deny", "user_reject", "cancelled", "validation", "stale", "conflict", "fault", "declared_error"];
const retryPolicies = ["refresh", "after-correction", "never"];
const actionKinds = ["retry", "refresh", "confirm", "inspect", "configure", "custom"];

export function isHarnessEnvelope(value: unknown): value is HarnessEnvelope<unknown> {
  if (!object(value) || !nonempty(value.requestId)) return false;
  if (value.warnings !== undefined && (!Array.isArray(value.warnings) || !value.warnings.every(
    (warning: unknown) => object(warning) && nonempty(warning.code) && typeof warning.message === "string" &&
      (warning.hook === undefined || typeof warning.hook === "string"),
  ))) return false;
  if (value.ok === true) {
    return (value.delivery === "committed" || value.delivery === "awaiting_confirmation") &&
      Object.hasOwn(value, "value") && !Object.hasOwn(value, "error");
  }
  if (value.ok !== false || Object.hasOwn(value, "value") || typeof value.delivery !== "string" ||
      !failureDeliveries.includes(value.delivery) || !object(value.error)) return false;
  const error = value.error;
  return nonempty(error.code) && typeof error.message === "string" && typeof error.haltTurn === "boolean" &&
    typeof error.disposition === "string" && errorDispositions.includes(error.disposition) &&
    typeof error.retry === "string" && retryPolicies.includes(error.retry) &&
    (error.recovery === undefined || typeof error.recovery === "string") &&
    (error.actions === undefined || (Array.isArray(error.actions) && error.actions.every(
      (action: unknown) => object(action) && typeof action.id === "string" && typeof action.label === "string" &&
        (action.kind === undefined || (typeof action.kind === "string" && actionKinds.includes(action.kind))) &&
        (action.target === undefined || typeof action.target === "string") &&
        (action.params === undefined || object(action.params)),
    )));
}

export function carrierFailure(requestId: string, uncertain: boolean): HarnessFailureEnvelope {
  return uncertain
    ? errorEnvelope({
        code: "CARRIER_RESPONSE_LOST", disposition: "fault", message: "The remote response could not be confirmed.", retry: "never",
      }, { requestId, delivery: "unknown" })
    : errorEnvelope({
        code: "CARRIER_UNAVAILABLE", disposition: "fault", message: "The remote carrier could not dispatch the request.", retry: "refresh",
      }, { requestId, delivery: "not_started" });
}

export function transportFailure(error: unknown, requestId: string, mutating: boolean): HarnessFailureEnvelope {
  const dispatched = object(error) && typeof error.dispatched === "boolean" ? error.dispatched : mutating;
  return carrierFailure(requestId, dispatched);
}

import type { DirectOutcome, InteractionFaultCause } from "@foxworth/boundary";
import type { HandoffFaultCause, HandoffOutcome } from "@foxworth/boundary/handoff";
import type { InvocationCertainty, JsonObject, JsonValue } from "@foxworth/boundary/program";

export type HarnessDelivery =
  | "not_started"
  | "not_completed"
  | "committed"
  | "awaiting_confirmation"
  | "unknown";

export type HarnessRetryPolicy = "refresh" | "after-correction" | "never";

/**
 * Distinguishes policy/validation errors (caller can adapt) from explicit user
 * rejection or cancellation (caller must halt the current turn).
 */
export type HarnessErrorDisposition =
  | "policy_deny"
  | "user_reject"
  | "cancelled"
  | "validation"
  | "stale"
  | "conflict"
  | "fault"
  | "declared_error";

export type HarnessActionKind =
  | "retry"
  | "refresh"
  | "confirm"
  | "inspect"
  | "configure"
  | "custom";

export type HarnessAction = Readonly<{
  id: string;
  label: string;
  kind?: HarnessActionKind;
  target?: string;
  params?: JsonObject;
}>;

export type HarnessWarning = Readonly<{
  code: string;
  message: string;
  hook?: string;
  details?: JsonValue;
}>;

export type HarnessErrorEnvelope = Readonly<{
  code: string;
  disposition: HarnessErrorDisposition;
  message: string;
  retry: HarnessRetryPolicy;
  haltTurn: boolean;
  recovery?: string;
  actions?: readonly HarnessAction[];
  details?: JsonValue;
}>;

export type HarnessSuccessEnvelope<T = JsonValue> = Readonly<{
  ok: true;
  requestId: string;
  delivery: "committed" | "awaiting_confirmation";
  value: T;
  warnings?: readonly HarnessWarning[];
}>;

export type HarnessFailureEnvelope = Readonly<{
  ok: false;
  requestId: string;
  delivery: HarnessDelivery;
  error: HarnessErrorEnvelope;
  warnings?: readonly HarnessWarning[];
}>;

export type HarnessEnvelope<T = JsonValue> =
  | HarnessSuccessEnvelope<T>
  | HarnessFailureEnvelope;

export type OutcomeEnvelopeOptions = Readonly<{
  requestId?: string;
  warnings?: readonly HarnessWarning[];
  deniedAs?: "policy_deny" | "user_reject" | "cancelled";
  mapDeclaredError?: (
    error: Readonly<{ code: string; details: JsonValue }>,
  ) => Partial<HarnessErrorEnvelope> & { delivery?: HarnessDelivery };
}>;

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Generate a pre-dispatch request ID safe for transport receipts and retries. */
export function createRequestId(prefix = "req"): string {
  const cleanPrefix = prefix.trim() || "req";
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${cleanPrefix}_${globalThis.crypto.randomUUID().replaceAll("-", "")}`;
  }
  return `${cleanPrefix}_${randomHex(16)}`;
}

export function mapBoundaryCertainty(certainty: InvocationCertainty): HarnessDelivery {
  switch (certainty) {
    case "not-started":
      return "not_started";
    case "not-completed":
      return "not_completed";
    case "completed":
      return "committed";
    case "unknown":
      return "unknown";
  }
}

export function okEnvelope<T>(
  value: T,
  options: Readonly<{
    requestId?: string;
    delivery?: "committed" | "awaiting_confirmation";
    warnings?: readonly HarnessWarning[];
  }> = {},
): HarnessSuccessEnvelope<T> {
  return Object.freeze({
    ok: true as const,
    requestId: options.requestId ?? createRequestId(),
    delivery: options.delivery ?? "committed",
    value,
    ...(options.warnings && options.warnings.length > 0
      ? { warnings: Object.freeze([...options.warnings]) }
      : {}),
  });
}

export function errorEnvelope(
  error: Readonly<{
    code: string;
    disposition: HarnessErrorDisposition;
    message: string;
    retry?: HarnessRetryPolicy;
    haltTurn?: boolean;
    recovery?: string;
    actions?: readonly HarnessAction[];
    details?: JsonValue;
  }>,
  options: Readonly<{
    requestId?: string;
    delivery?: HarnessDelivery;
    warnings?: readonly HarnessWarning[];
  }> = {},
): HarnessFailureEnvelope {
  const haltTurn =
    error.haltTurn ??
    (error.disposition === "user_reject" || error.disposition === "cancelled");
  const retry =
    error.retry ??
    (haltTurn
      ? "never"
      : error.disposition === "stale" || error.disposition === "conflict"
        ? "refresh"
        : error.disposition === "validation" || error.disposition === "policy_deny"
          ? "after-correction"
          : "never");
  const delivery =
    options.delivery ??
    (error.disposition === "validation" ||
    error.disposition === "policy_deny" ||
    error.disposition === "user_reject" ||
    error.disposition === "stale" ||
    error.disposition === "conflict"
      ? "not_started"
      : error.disposition === "cancelled"
        ? "not_completed"
        : "unknown");

  return Object.freeze({
    ok: false as const,
    requestId: options.requestId ?? createRequestId(),
    delivery,
    error: Object.freeze({
      code: error.code,
      disposition: error.disposition,
      message: error.message,
      retry,
      haltTurn,
      ...(error.recovery === undefined ? {} : { recovery: error.recovery }),
      ...(error.actions && error.actions.length > 0
        ? { actions: Object.freeze(error.actions.map((action) => Object.freeze({ ...action }))) }
        : {}),
      ...(error.details === undefined ? {} : { details: error.details }),
    }),
    ...(options.warnings && options.warnings.length > 0
      ? { warnings: Object.freeze([...options.warnings]) }
      : {}),
  });
}

function classifyDeniedCode(
  code: string | undefined,
  fallback: "policy_deny" | "user_reject" | "cancelled",
): HarnessErrorDisposition {
  const normalized = (code ?? "").toLowerCase();
  if (
    normalized === "user_reject" ||
    normalized === "user-reject" ||
    normalized === "user_rejected" ||
    normalized === "rejected_by_user"
  ) {
    return "user_reject";
  }
  if (normalized === "cancelled" || normalized === "canceled" || normalized === "aborted") {
    return "cancelled";
  }
  return fallback;
}

function mapFaultCause(
  cause: InteractionFaultCause | HandoffFaultCause,
  delivery: HarnessDelivery,
  message: string,
  details?: JsonValue,
): HarnessErrorEnvelope {
  switch (cause) {
    case "invalid-input":
      return Object.freeze({
        code: "INVALID_INPUT",
        disposition: "validation" as const,
        message,
        retry: "after-correction" as const,
        haltTurn: false,
        recovery: "Inspect the interaction input schema and resubmit corrected parameters.",
        ...(details === undefined ? {} : { details }),
      });
    case "revoked":
      return Object.freeze({
        code: "BINDING_REVOKED",
        disposition: "stale" as const,
        message,
        retry: "refresh" as const,
        haltTurn: false,
        recovery: "Refresh the binding or grant before retrying.",
        ...(details === undefined ? {} : { details }),
      });
    case "denied":
      return Object.freeze({
        code: "POLICY_DENIED",
        disposition: "policy_deny" as const,
        message,
        retry: "after-correction" as const,
        haltTurn: false,
        recovery: "Request a broader grant or choose an authorized interaction.",
        ...(details === undefined ? {} : { details }),
      });
    case "admission-failed":
      return Object.freeze({
        code: "ADMISSION_FAILED",
        disposition: "policy_deny" as const,
        message,
        retry: delivery === "not_started" ? ("refresh" as const) : ("never" as const),
        haltTurn: false,
        recovery: "Re-authenticate or verify host admission state.",
        ...(details === undefined ? {} : { details }),
      });
    case "idempotency-conflict":
      return Object.freeze({
        code: "IDEMPOTENCY_CONFLICT",
        disposition: "conflict" as const,
        message,
        retry: "after-correction" as const,
        haltTurn: false,
        recovery: "Use a new idempotency key, or resubmit the input originally sent with this key.",
        ...(details === undefined ? {} : { details }),
      });
    case "idempotency-fenced":
      return Object.freeze({
        code: "IDEMPOTENCY_FENCED",
        disposition: "conflict" as const,
        message,
        retry: "never" as const,
        haltTurn: false,
        recovery: "This idempotency key is fenced; inspect current state before taking further action.",
        ...(details === undefined ? {} : { details }),
      });
    case "precondition-failed":
      return Object.freeze({
        code: "PRECONDITION_FAILED",
        disposition: "stale" as const,
        message,
        retry: "refresh" as const,
        haltTurn: false,
        recovery: "Refresh current state and preconditions before retrying.",
        ...(details === undefined ? {} : { details }),
      });
    case "invalid-invocation":
      return Object.freeze({
        code: "INVALID_INVOCATION",
        disposition: "validation" as const,
        message,
        retry: "refresh" as const,
        haltTurn: false,
        recovery: "Refresh the binding manifest and verify contract digests.",
        ...(details === undefined ? {} : { details }),
      });
    case "invalid-realization-outcome":
    case "realization-failed":
    case "request-failed":
      return Object.freeze({
        code: cause.toUpperCase().replaceAll("-", "_"),
        disposition: "fault" as const,
        message,
        retry: delivery === "not_started" ? ("after-correction" as const) : ("never" as const),
        haltTurn: false,
        recovery:
          delivery === "unknown"
            ? "Delivery is unknown; inspect current state before retrying to avoid duplicate effects."
            : "Inspect host logs and current state before retrying.",
        ...(details === undefined ? {} : { details }),
      });
  }
}

/** Convert a Boundary native `tryCallers` DirectOutcome into an honest wire envelope. */
export function envelopeFromDirectOutcome<Output, Errors>(
  outcome: DirectOutcome<Output, Errors>,
  options: OutcomeEnvelopeOptions = {},
): HarnessEnvelope<Output> {
  const requestId = options.requestId ?? createRequestId();
  const warnings = options.warnings;
  switch (outcome.kind) {
    case "ok":
      return okEnvelope(outcome.value, { requestId, delivery: "committed", warnings });
    case "declared-error": {
      const details = outcome.details as JsonValue;
      const mapped = options.mapDeclaredError?.({ code: outcome.code, details });
      return errorEnvelope(
        {
          code: mapped?.code ?? outcome.code,
          disposition: mapped?.disposition ?? "declared_error",
          message: mapped?.message ?? `Interaction returned declared error: ${outcome.code}`,
          retry: mapped?.retry ?? "after-correction",
          haltTurn: mapped?.haltTurn,
          recovery: mapped?.recovery,
          actions: mapped?.actions,
          details: mapped?.details ?? details,
        },
        { requestId, delivery: mapped?.delivery ?? "not_completed", warnings },
      );
    }
    case "denied": {
      const disposition = options.deniedAs ?? "policy_deny";
      return errorEnvelope(
        {
          code: disposition === "user_reject" ? "USER_REJECTED" : disposition === "cancelled" ? "CANCELLED" : "POLICY_DENIED",
          disposition,
          message:
            disposition === "user_reject"
              ? "The user rejected this interaction."
              : disposition === "cancelled"
                ? "The interaction was cancelled before execution."
                : "Interaction admission was denied by host policy.",
          recovery:
            disposition === "policy_deny"
              ? "Adapt the plan to permitted interactions or request an explicit grant."
              : undefined,
        },
        { requestId, delivery: "not_started", warnings },
      );
    }
    case "fault": {
      const delivery = mapBoundaryCertainty(outcome.certainty);
      const err = mapFaultCause(outcome.cause, delivery, outcome.message);
      return errorEnvelope(err, { requestId, delivery, warnings });
    }
  }
}

/** Convert a Boundary `HandoffOutcome` into an honest wire envelope without certainty flattening. */
export function envelopeFromHandoffOutcome(
  outcome: HandoffOutcome,
  options: OutcomeEnvelopeOptions = {},
): HarnessEnvelope<JsonValue> {
  const requestId = options.requestId ?? createRequestId();
  const warnings = options.warnings;
  const delivery = mapBoundaryCertainty(outcome.certainty);

  switch (outcome.result.kind) {
    case "returned":
      return okEnvelope(outcome.result.value, { requestId, delivery: "committed", warnings });
    case "proposed":
      return okEnvelope(outcome.result.proposal, {
        requestId,
        delivery: "awaiting_confirmation",
        warnings,
      });
    case "declared-error": {
      const mapped = options.mapDeclaredError?.({
        code: outcome.result.code,
        details: outcome.result.details,
      });
      return errorEnvelope(
        {
          code: mapped?.code ?? outcome.result.code,
          disposition: mapped?.disposition ?? "declared_error",
          message: mapped?.message ?? `Interaction returned declared error: ${outcome.result.code}`,
          retry: mapped?.retry ?? "after-correction",
          haltTurn: mapped?.haltTurn,
          recovery: mapped?.recovery,
          actions: mapped?.actions,
          details: mapped?.details ?? outcome.result.details,
        },
        { requestId, delivery: mapped?.delivery ?? "not_completed", warnings },
      );
    }
    case "denied": {
      const disposition = classifyDeniedCode(
        outcome.result.code,
        options.deniedAs ?? "policy_deny",
      );
      return errorEnvelope(
        {
          code: outcome.result.code || "POLICY_DENIED",
          disposition,
          message:
            disposition === "user_reject"
              ? "The user rejected this interaction."
              : disposition === "cancelled"
                ? "The interaction was cancelled before execution."
                : `Interaction denied by policy (${outcome.result.code}).`,
          recovery:
            disposition === "policy_deny"
              ? "Adjust inputs, use a permitted interaction, or request owner authorization."
              : undefined,
        },
        { requestId, delivery: "not_started", warnings },
      );
    }
    case "fault": {
      const details =
        outcome.result.issues && outcome.result.issues.length > 0
          ? ({ issues: outcome.result.issues } as unknown as JsonValue)
          : undefined;
      const err = mapFaultCause(
        outcome.result.cause,
        delivery,
        `Interaction fault: ${outcome.result.cause}`,
        details,
      );
      return errorEnvelope(err, { requestId, delivery, warnings });
    }
  }
}

export function isPolicyDeny(envelope: HarnessEnvelope<unknown>): boolean {
  return !envelope.ok && envelope.error.disposition === "policy_deny";
}

export function shouldHaltTurn(envelope: HarnessEnvelope<unknown>): boolean {
  return !envelope.ok && envelope.error.haltTurn;
}

/**
 * True only when the failed call is proven not to have started side effects
 * and declares a non-"never" retry strategy.
 */
export function canSafelyRetry(envelope: HarnessEnvelope<unknown>): boolean {
  return !envelope.ok && envelope.delivery === "not_started" && envelope.error.retry !== "never";
}

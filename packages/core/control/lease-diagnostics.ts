import { controlError } from "./errors";
import { beforeAttempt, messageOf } from "./kernel-shared";
import { attemptRefMatches, snapshotAttemptRecord } from "./records";
import type {
  AttemptExecution,
  AttemptRecord,
  AttemptVerification,
  ControlClock,
  ControlJournal,
  UntypedAttemptRef,
} from "./types";

export type UncertainDiagnostic =
  | Readonly<{
      readonly reason: "attempt-lease-active";
      readonly attemptId: string;
      readonly leaseOwner: string;
      readonly leaseExpiresAt: number;
      readonly leaseRemainingMs: number;
      readonly reconcilableAt: number;
    }>
  | Readonly<{
      readonly reason: "reconcile-uncertain";
      readonly attemptId: string;
      readonly leaseOwner: string;
      readonly leaseExpiresAt: number;
    }>;

export type AttemptLeaseInspection = Readonly<{
  readonly attemptId: string;
  readonly execution: AttemptExecution;
  readonly verification: AttemptVerification;
  readonly owner: string;
  readonly fence: number;
  readonly expiresAt: number;
  readonly now: number;
  readonly active: boolean;
  readonly remainingMs: number;
  readonly reconcilableAt: number;
}>;

const uncertainDiagnostics = new WeakMap<object, UncertainDiagnostic>();

/** @internal Record host-local uncertainty context without mutating EffectResult. */
export function recordUncertainDiagnostic(
  result: unknown,
  diagnostic: UncertainDiagnostic,
): void {
  if (result !== null && typeof result === "object") {
    uncertainDiagnostics.set(result, Object.freeze({ ...diagnostic }));
  }
}

/**
 * Inspect host-local diagnostic context attached to an uncertain `EffectResult`
 * returned by `admin.reconcile`, without mutating the portable wire envelope.
 */
export function getUncertainDiagnostic(
  result: unknown,
): UncertainDiagnostic | undefined {
  if (result === null || typeof result !== "object") return undefined;
  return uncertainDiagnostics.get(result);
}

/**
 * Inspect the durable lease state of an attempt against a clock so hosts can
 * tell whether `admin.reconcile` will skip as active or claim reconciliation.
 */
export async function inspectAttemptLease(
  journal: Pick<ControlJournal, "getAttempt">,
  attemptRefOrId: UntypedAttemptRef | string,
  clock: ControlClock,
): Promise<AttemptLeaseInspection | undefined> {
  if (!journal || typeof journal.getAttempt !== "function") {
    throw new TypeError("control journal is required");
  }
  if (!clock || typeof clock.now !== "function") {
    throw new TypeError("control clock is required");
  }
  const id =
    typeof attemptRefOrId === "string" ? attemptRefOrId : attemptRefOrId?.id;
  if (typeof id !== "string" || !id.trim()) {
    throw controlError(
      "CONTROL_INVALID_RECORD",
      "attempt.id",
      "attempt reference requires a non-empty id",
    );
  }
  let raw: AttemptRecord | undefined;
  try {
    raw = await journal.getAttempt(id);
  } catch (error) {
    throw beforeAttempt(error, `attempt.${id}`, "attempt lookup failed");
  }
  if (raw === undefined) return undefined;
  const record = snapshotAttemptRecord(raw);
  if (record.id !== id) {
    throw controlError(
      "CONTROL_INTEGRITY_MISMATCH",
      `attempt.${id}`,
      "journal attempt id does not match its requested key",
    );
  }
  if (
    typeof attemptRefOrId !== "string" &&
    !attemptRefMatches(attemptRefOrId, record)
  ) {
    throw controlError(
      "CONTROL_INTEGRITY_MISMATCH",
      `attempt.${record.id}`,
      "attempt handle does not match its durable record",
    );
  }
  let now: number;
  try {
    now = clock.now();
  } catch (error) {
    throw controlError(
      "CONTROL_INVALID_CLOCK",
      "attempt.lease.now",
      messageOf(error, "control clock failed"),
      error,
    );
  }
  if (!Number.isFinite(now)) {
    throw controlError(
      "CONTROL_INVALID_CLOCK",
      "attempt.lease.now",
      "control clock must return a finite timestamp",
    );
  }
  const remainingMs = Math.max(0, record.lease.expiresAt - now);
  return Object.freeze({
    attemptId: record.id,
    execution: record.execution,
    verification: record.verification,
    owner: record.lease.owner,
    fence: record.lease.fence,
    expiresAt: record.lease.expiresAt,
    now,
    active: record.lease.expiresAt > now,
    remainingMs,
    reconcilableAt: record.lease.expiresAt,
  });
}

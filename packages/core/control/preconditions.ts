import { cloneJson, jsonEquals, type JsonValue } from "@foxworth/boundary/program";
import { controlError, ControlError } from "./errors";
import type { AnyControlHook } from "./types";

export type PreconditionPhase = "plan" | "execute";

export type PreconditionCheckArgs<
  Input = unknown,
  State extends JsonValue = JsonValue,
  Context = unknown,
> = Readonly<{
  readonly phase: PreconditionPhase;
  readonly actor?: unknown;
  readonly input: Input;
  readonly preconditions: JsonValue;
  readonly baseline?: JsonValue;
  readonly state?: State;
  readonly context: Context;
}>;

export type PreconditionCheckOutcome =
  | boolean
  | Readonly<{ readonly ok: true }>
  | Readonly<{ readonly ok: false; readonly reason?: string }>;

export function validatePreconditions(
  value: unknown,
  path = "control.request.preconditions",
): JsonValue | undefined {
  if (value === undefined) return undefined;
  if (value === null) {
    throw controlError(
      "CONTROL_INVALID_PRECONDITION",
      path,
      "preconditions cannot be null",
    );
  }
  try {
    return cloneJson(value as JsonValue, path);
  } catch (error) {
    throw controlError(
      "CONTROL_INVALID_PRECONDITION",
      path,
      error instanceof Error ? error.message : "preconditions must be portable JSON",
      error,
    );
  }
}

export async function evaluateHookPrecondition<Context>(
  hook: AnyControlHook<Context>,
  args: PreconditionCheckArgs<unknown, JsonValue, Context>,
  path: string,
): Promise<void> {
  if (!hook.checkPrecondition) return;
  let result: PreconditionCheckOutcome;
  try {
    result = await hook.checkPrecondition(args);
  } catch (error) {
    if (error instanceof ControlError && error.code === "CONTROL_PRECONDITION_FAILED") {
      throw error;
    }
    throw controlError(
      "CONTROL_PRECONDITION_FAILED",
      path,
      error instanceof Error ? error.message : "precondition check failed",
      error,
    );
  }
  if (result === true) return;
  if (result === false) {
    throw controlError("CONTROL_PRECONDITION_FAILED", path, "precondition failed");
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (result.ok === true) return;
    if (result.ok === false) {
      const reason =
        typeof result.reason === "string" && result.reason.trim().length > 0
          ? result.reason
          : "precondition failed";
      throw controlError("CONTROL_PRECONDITION_FAILED", path, reason);
    }
  }
  throw controlError(
    "CONTROL_PRECONDITION_FAILED",
    path,
    "precondition check returned an invalid outcome",
  );
}

export function assertBaselinePrecondition(
  baseline: JsonValue,
  preconditions: JsonValue,
  path: string,
): void {
  if (!jsonEquals(baseline, preconditions)) {
    throw controlError(
      "CONTROL_PRECONDITION_FAILED",
      path,
      "plan baseline does not satisfy preconditions",
    );
  }
}

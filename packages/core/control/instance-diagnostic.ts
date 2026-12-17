import {
  DIAGNOSTIC_PROVENANCE_SYMBOL,
  formatDuplicateBoundaryInstanceMessage,
  LOCAL_INSTANCE_ID,
  readForeignProvenance,
  stampDiagnosticProvenance,
} from "@foxworth/boundary/program";
import { controlError, type ControlDiagnosticCode, type ControlError } from "./errors";

export const INSTANCE_DIAGNOSTIC_SYMBOL = DIAGNOSTIC_PROVENANCE_SYMBOL;
export { LOCAL_INSTANCE_ID };

export type InstanceDiagnosticKind = "ControlRequester" | "ResolvedControl";

/** Stamp non-enumerable, immutable diagnostic provenance sharing the package's single instance ID. */
export function stampInstanceDiagnostic<Value extends object>(
  target: Value,
  kind: InstanceDiagnosticKind,
): Value {
  return stampDiagnosticProvenance(target, kind);
}

/** Build a rejection ControlError, upgrading foreign provenance to `DUPLICATE_BOUNDARY_INSTANCE`. */
export function rejectWithInstanceDiagnostic(
  fallbackCode: ControlDiagnosticCode,
  path: string,
  fallbackMessage: string,
  value: unknown,
  expectedKind: InstanceDiagnosticKind,
): ControlError {
  const foreign = readForeignProvenance(value);
  if (foreign) {
    return controlError(
      "DUPLICATE_BOUNDARY_INSTANCE",
      path,
      formatDuplicateBoundaryInstanceMessage(expectedKind, foreign),
    );
  }
  return controlError(fallbackCode, path, fallbackMessage);
}

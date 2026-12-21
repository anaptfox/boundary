import { BoundaryErrorBase } from "@foxworth/boundary/program";
import type { HandoffValidationIssue } from "./types";

export type HandoffDiagnosticCode =
  | "INVALID_MANIFEST"
  | "INVALID_HANDOFF_LIMITS"
  | "PAYLOAD_TOO_LARGE"
  | "PAYLOAD_TOO_DEEP"
  | "PAYLOAD_CONTAINER_TOO_WIDE"
  | "PAYLOAD_STRING_TOO_LONG"
  | "PAYLOAD_TOO_MANY_NODES"
  | "UNSUPPORTED_VERSION"
  | "INVALID_INVOCATION"
  | "STALE_BINDING"
  | "STALE_INSTALLATION"
  | "INTERACTION_NOT_EXPOSED"
  | "MODE_NOT_EXPOSED"
  | "STALE_CONTRACT"
  | "STALE_REALIZATION"
  | "INVALID_INPUT"
  | "INVALID_OUTCOME";

export class HandoffError extends BoundaryErrorBase {
  declare readonly code: HandoffDiagnosticCode;
  readonly issues?: readonly HandoffValidationIssue[];
  /** Zero-payload redacted path (`$.<additional>` / `[*]`) safe for telemetry facts. */
  readonly sanitizedPath?: string;

  constructor(
    code: HandoffDiagnosticCode,
    path: string,
    message: string,
    options: Readonly<{
      cause?: unknown;
      issues?: readonly HandoffValidationIssue[];
      sanitizedPath?: string;
    }> = {},
  ) {
    super(code, path, message, options);
    this.name = "HandoffError";
    if (options.sanitizedPath !== undefined) {
      this.sanitizedPath = options.sanitizedPath;
    }
    if (options.issues !== undefined) {
      this.issues = Object.freeze(
        options.issues.map((issue) =>
          Object.freeze({ path: issue.path, message: issue.message }),
        ),
      );
    }
  }
}

export function manifestError(path: string, message: string, cause?: unknown): HandoffError {
  return new HandoffError("INVALID_MANIFEST", path, message, { cause });
}

export function outcomeError(path: string, message: string): HandoffError {
  return new HandoffError("INVALID_OUTCOME", path, message);
}

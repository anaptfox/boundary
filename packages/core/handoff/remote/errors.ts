import type {
  AnyInteractionDefinition,
  DefinitionErrors,
  InteractionHandle,
  ProjectedInteractionHandle,
} from "@foxworth/boundary";
import type { HandoffDiagnosticCode } from "../errors";
import type { HandoffValidationIssue } from "../types";
import { BoundaryErrorBase, type JsonValue, type Sha256Digest } from "@foxworth/boundary/program";

export type AdapterDiagnosticCode =
  | "INVALID_DECLARATION"
  | "DUPLICATE_DECLARATION"
  | "INTERACTION_NOT_EXPOSED"
  | "INVALID_REQUEST"
  | "INVALID_RESPONSE"
  | "UNSUPPORTED_SCHEMA"
  | "SCHEMA_MISMATCH"
  | "STALE_BINDING"
  | "STALE_CONTRACT"
  | "STALE_REFERENCE"
  | "TRANSPORT_FAILURE"
  | "REMOTE_EXECUTION_FAILED";

export class AdapterError extends BoundaryErrorBase {
  declare readonly code: AdapterDiagnosticCode;

  constructor(
    code: AdapterDiagnosticCode,
    path: string,
    message: string,
    options: Readonly<{ cause?: unknown }> = {},
  ) {
    super(code, path, message, options);
    // Local diagnostics must not become enumerable wire data.
    Object.defineProperty(this, "cause", { enumerable: false });
    this.name = "AdapterError";
  }
}

/**
 * Exact Boundary diagnostic codes that can be returned as a pre-dispatch
 * protocol rejection over any transport (HTTP, Iroh BiStream, Mailbox, Waist).
 *
 * Includes forward-compatible `(string & {})` so newer server codes cross
 * intact without collapsing to `STALE_BINDING` or `INVALID_REQUEST`.
 */
export type ProtocolRejectionCode =
  | HandoffDiagnosticCode
  | "INVALID_REQUEST"
  | "ROUTE_NOT_FOUND"
  | (string & {});

export type ProtocolRejectionHttpStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429;

export type RemoteProtocolRejectionOptions = Readonly<{
  code: ProtocolRejectionCode;
  path: string;
  issues?: readonly HandoffValidationIssue[];
  httpStatus?: ProtocolRejectionHttpStatus;
  message?: string;
}>;

/**
 * Single source of truth for the conflict rule in `docs/spec/04`, `docs/spec/06`,
 * `tests/conformance/v1/handoff-rejection.json`, and Rust `boundary::reach`.
 */
export function isConflictRejectionCode(code: string): boolean {
  return (
    code.startsWith("STALE_") ||
    code === "INTERACTION_NOT_EXPOSED" ||
    code === "MODE_NOT_EXPOSED"
  );
}

/** Pure HTTP status projection for recognized protocol rejections. */
export function httpStatusForRejectionCode(code: string): 400 | 409 {
  return isConflictRejectionCode(code) ? 409 : 400;
}

function freezeRejectionIssues(
  issues: readonly HandoffValidationIssue[] | undefined,
): readonly HandoffValidationIssue[] | undefined {
  if (issues === undefined || issues.length === 0) return undefined;
  return Object.freeze(
    issues.map((issue) =>
      Object.freeze({ path: issue.path, message: issue.message }),
    ),
  );
}

/**
 * A validated server diagnostic proving dispatch did not begin (`certainty: "not-started"`).
 *
 * Transport-neutral: extends `BoundaryErrorBase` directly so exact diagnostic
 * codes (`STALE_BINDING`, `STALE_INSTALLATION`, `STALE_CONTRACT`,
 * `STALE_REALIZATION`, `INTERACTION_NOT_EXPOSED`, `MODE_NOT_EXPOSED`,
 * `INVALID_INVOCATION`, `UNSUPPORTED_VERSION`, `INVALID_REQUEST`, ...) are
 * never collapsed into HTTP status buckets, and `httpStatus` is optional.
 */
export class RemoteProtocolRejection extends BoundaryErrorBase {
  declare readonly code: ProtocolRejectionCode;
  readonly certainty = "not-started" as const;
  readonly isConflict: boolean;
  declare readonly issues?: readonly HandoffValidationIssue[];
  declare readonly httpStatus?: ProtocolRejectionHttpStatus;

  constructor(options: RemoteProtocolRejectionOptions) {
    const { code, path } = options;
    super(
      code,
      path,
      options.message ?? `the remote protocol rejected the invocation: ${code}`,
    );
    this.name = "RemoteProtocolRejection";
    this.isConflict = isConflictRejectionCode(code);
    const frozen = freezeRejectionIssues(options.issues);
    if (frozen !== undefined) {
      this.issues = frozen;
    }
    if (options.httpStatus !== undefined) {
      this.httpStatus = options.httpStatus;
    }
  }
}

type DefinitionOf<Handle> = Handle extends ProjectedInteractionHandle<
  InteractionHandle<infer Definition>,
  any
> ? Definition : AnyInteractionDefinition;

export type InteractionDeclaredError<Handle> = DefinitionErrors<
  DefinitionOf<Handle>
> extends infer Errors extends Readonly<Record<string, JsonValue>>
  ? {
      [Code in keyof Errors & string]: Readonly<{
        code: Code;
        details: Errors[Code];
      }>;
    }[keyof Errors & string]
  : never;

export class RemoteDomainError<Value extends Readonly<{
  code: string;
  details: JsonValue;
}> = Readonly<{ code: string; details: JsonValue }>> extends BoundaryErrorBase {
  declare readonly code: "REMOTE_DOMAIN_ERROR";
  readonly interactionId: string;
  readonly expectedContractDigest: Sha256Digest;
  readonly value: Value;

  constructor(
    interactionId: string,
    expectedContractDigest: Sha256Digest,
    value: Value,
  ) {
    super("REMOTE_DOMAIN_ERROR", `${interactionId}.error`, "the interaction returned a declared domain error");
    this.name = "RemoteDomainError";
    this.interactionId = interactionId;
    this.expectedContractDigest = expectedContractDigest;
    this.value = value;
  }
}

export type RemoteInteractionDomainError<Handle> = RemoteDomainError<
  InteractionDeclaredError<Handle>
>;

export function isDomainErrorFor<Handle extends {
  readonly interactionId: string;
  readonly contractDigest: Sha256Digest;
}>(
  handle: Handle,
  error: unknown,
): error is RemoteInteractionDomainError<Handle> {
  return error instanceof RemoteDomainError
    && error.interactionId === handle.interactionId
    && error.expectedContractDigest === handle.contractDigest;
}

/** The invocation crossed the dispatch boundary, so its consequence is unknown. */
export class RemoteInvocationError extends BoundaryErrorBase {
  declare readonly code: "REMOTE_INVOCATION_FAILED";
  readonly certainty = "unknown" as const;
  readonly phase: "transport" | "response";

  constructor(
    phase: "transport" | "response",
    message: string,
    options: Readonly<{ cause?: unknown }> = {},
  ) {
    super("REMOTE_INVOCATION_FAILED", "transport.invoke", message, options);
    Object.defineProperty(this, "cause", { enumerable: false });
    this.name = "RemoteInvocationError";
    this.phase = phase;
  }
}

export class RemoteProtocolError extends BoundaryErrorBase {
  readonly certainty: string;

  constructor(code: string, path: string, message: string, certainty = "not-started") {
    super(code, path, message);
    this.name = "RemoteProtocolError";
    this.certainty = certainty;
  }
}

export class RemoteExecutionError extends BoundaryErrorBase {
  declare readonly code: "REMOTE_EXECUTION_FAILED";
  readonly certainty: string;
  override readonly cause: string;
  readonly issues?: readonly HandoffValidationIssue[];

  constructor(
    path: string,
    certainty: string,
    cause: string,
    issues?: readonly HandoffValidationIssue[],
  ) {
    super("REMOTE_EXECUTION_FAILED", path, "the interaction could not be completed");
    this.name = "RemoteExecutionError";
    this.certainty = certainty;
    this.cause = cause;
    if (issues !== undefined) {
      this.issues = Object.freeze(
        issues.map((issue) =>
          Object.freeze({ path: issue.path, message: issue.message }),
        ),
      );
    }
  }
}

export type RemoteInteractionError<Handle> =
  | RemoteInteractionDomainError<Handle>
  | RemoteProtocolError
  | RemoteExecutionError
  | RemoteInvocationError
  | RemoteProtocolRejection
  | AdapterError;

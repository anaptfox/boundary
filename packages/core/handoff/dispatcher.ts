import type { ProjectionBindingManifest } from "@foxworth/boundary/program";
import {
  DEFAULT_HANDOFF_LIMITS,
  validateHandoffLimits,
  type HandoffLimits,
} from "./bounds";
import { HandoffError } from "./errors";
import { createCheckedHandoff } from "./execute";
import { validateHandoffInvocation } from "./messages";
import {
  AdapterError,
  isConflictRejectionCode,
  RemoteProtocolRejection,
  type ProtocolRejectionCode,
} from "./remote/errors";
import type {
  CheckedHandoff,
  HandoffExecutable,
  HandoffInvocation,
  HandoffOutcome,
  HandoffValidationIssue,
} from "./types";

/**
 * Structural subset of `BindingSlot` so `@foxworth/boundary/handoff` stays
 * decoupled from `@foxworth/boundary` (Host) — mirroring `HandoffExecutable`.
 */
export interface HandoffBindingSlot<
  Binding extends HandoffExecutable = HandoffExecutable,
> {
  readonly current: Binding;
  readonly manifest: ProjectionBindingManifest;
}

export type HandoffTarget<
  Binding extends HandoffExecutable = HandoffExecutable,
> = Binding | HandoffBindingSlot<Binding>;

export type HandoffRejection =
  | Readonly<{
      kind: "protocol";
      certainty: "not-started";
      code: ProtocolRejectionCode;
      path: string;
      issues?: readonly HandoffValidationIssue[];
      isConflict: boolean;
      message: string;
    }>
  | Readonly<{
      kind: "internal";
      certainty: "not-started" | "unknown";
      code: "REMOTE_EXECUTION_FAILED";
      message: string;
    }>;

export type HandoffDispatchResult =
  | Readonly<{ kind: "outcome"; outcome: HandoffOutcome }>
  | Readonly<{ kind: "rejection"; rejection: HandoffRejection }>;

export type HandoffContextResolver<Request, Context> = (
  request: Request,
) => Context | Promise<Context>;

export type CreateHandoffDispatcherOptions = Readonly<{
  limits?: Partial<HandoffLimits>;
  onBindingChanged?: (manifest: ProjectionBindingManifest) => void;
}>;

export interface HandoffDispatcher<Context = unknown> {
  inspect(): Promise<ProjectionBindingManifest>;
  dispatch(
    rawInvocation: unknown,
    resolveContext: () => Context | Promise<Context>,
  ): Promise<HandoffDispatchResult>;
  readonly activeHandoffBuilds: number;
}

function isBindingSlot(target: HandoffTarget): target is HandoffBindingSlot {
  return (
    target !== null &&
    typeof target === "object" &&
    "current" in target &&
    target.current !== null &&
    typeof target.current === "object" &&
    typeof (target.current as HandoffExecutable).invoke === "function"
  );
}

function isHandoffExecutable(value: unknown): value is HandoffExecutable {
  return (
    value !== null &&
    typeof value === "object" &&
    "manifest" in value &&
    typeof (value as HandoffExecutable).resolve === "function" &&
    typeof (value as HandoffExecutable).invoke === "function"
  );
}

function manifestSafeLimits(limits: HandoffLimits): HandoffLimits {
  return Object.freeze({
    maxPayloadBytes: Math.max(DEFAULT_HANDOFF_LIMITS.maxPayloadBytes, limits.maxPayloadBytes),
    maxJsonDepth: Math.max(DEFAULT_HANDOFF_LIMITS.maxJsonDepth, limits.maxJsonDepth),
    maxContainerEntries: Math.max(DEFAULT_HANDOFF_LIMITS.maxContainerEntries, limits.maxContainerEntries),
    maxStringLength: Math.max(DEFAULT_HANDOFF_LIMITS.maxStringLength, limits.maxStringLength),
    maxTotalNodes: Math.max(DEFAULT_HANDOFF_LIMITS.maxTotalNodes, limits.maxTotalNodes),
  });
}

function freezeIssues(
  issues: readonly HandoffValidationIssue[] | undefined,
): readonly HandoffValidationIssue[] | undefined {
  if (issues === undefined || issues.length === 0) return undefined;
  return Object.freeze(
    issues.map((issue) =>
      Object.freeze({ path: issue.path, message: issue.message }),
    ),
  );
}

function protocolRejection(
  code: ProtocolRejectionCode,
  path: string,
  issues?: readonly HandoffValidationIssue[],
): HandoffRejection {
  const frozen = freezeIssues(issues);
  return Object.freeze({
    kind: "protocol" as const,
    certainty: "not-started" as const,
    code,
    path,
    ...(frozen === undefined ? {} : { issues: frozen }),
    isConflict: isConflictRejectionCode(code),
    message: "The version 1 Handoff invocation was rejected.",
  });
}

function internalRejection(
  certainty: "not-started" | "unknown",
): HandoffRejection {
  return Object.freeze({
    kind: "internal" as const,
    certainty,
    code: "REMOTE_EXECUTION_FAILED" as const,
    message: "The interaction could not be completed.",
  });
}

function rejectionFromError(
  error: unknown,
  enteredDispatch: boolean,
): HandoffRejection {
  if (error instanceof HandoffError) {
    return protocolRejection(error.code, error.path, error.issues);
  }
  if (error instanceof AdapterError) {
    return protocolRejection(error.code, error.path);
  }
  return internalRejection(enteredDispatch ? "unknown" : "not-started");
}

/**
 * Convert a validated wire/transport protocol rejection into a transport-neutral
 * `RemoteProtocolRejection` error (for client transports).
 */
export function rejectionToError(
  rejection: Extract<HandoffRejection, { readonly kind: "protocol" }>,
  options: Readonly<{ httpStatus?: 400 | 409 }> = {},
): RemoteProtocolRejection {
  return new RemoteProtocolRejection({
    code: rejection.code,
    path: rejection.path,
    issues: rejection.issues,
    httpStatus: options.httpStatus,
  });
}

/**
 * Transport-neutral server-side dispatcher for one live Binding or `BindingSlot`.
 */
export function createHandoffDispatcher<Context = unknown>(
  target: HandoffTarget,
  options: CreateHandoffDispatcherOptions = {},
): HandoffDispatcher<Context> {
  if (!isBindingSlot(target) && !isHandoffExecutable(target)) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createHandoffDispatcher.target",
      "target must be a ProjectionBinding or BindingSlot",
    );
  }
  const limits = options.limits === undefined ? undefined : validateHandoffLimits(options.limits);
  const handoffLimits = limits === undefined ? undefined : manifestSafeLimits(limits);

  let cachedBinding: HandoffExecutable | undefined;
  let cachedHandoff: Promise<CheckedHandoff<Context>> | undefined;
  let builds = 0;

  function activeBinding(): HandoffExecutable {
    return isBindingSlot(target) ? target.current : target;
  }

  function getCheckedHandoff(): Promise<CheckedHandoff<Context>> {
    const current = activeBinding();
    if (cachedBinding === current && cachedHandoff !== undefined) {
      return cachedHandoff;
    }
    const previous = cachedBinding;
    cachedBinding = current;
    builds += 1;
    const promise = createCheckedHandoff<Context>(current, handoffLimits).then(
      (handoff) => {
        if (previous !== undefined && options.onBindingChanged) {
          options.onBindingChanged(handoff.manifest);
        }
        return handoff;
      },
      (error) => {
        if (cachedHandoff === promise) {
          cachedBinding = undefined;
          cachedHandoff = undefined;
        }
        throw error;
      },
    );
    cachedHandoff = promise;
    return promise;
  }

  return Object.freeze({
    get activeHandoffBuilds() {
      return builds;
    },

    async inspect(): Promise<ProjectionBindingManifest> {
      const handoff = await getCheckedHandoff();
      return handoff.manifest;
    },

    async dispatch(
      rawInvocation: unknown,
      resolveContext: () => Context | Promise<Context>,
    ): Promise<HandoffDispatchResult> {
      let enteredDispatch = false;
      try {
        // Reject malformed v1 envelopes before resolving host context.
        const invocation: HandoffInvocation = validateHandoffInvocation(rawInvocation, limits);
        const handoff = await getCheckedHandoff();

        if (typeof resolveContext !== "function") {
          throw new AdapterError(
            "INVALID_DECLARATION",
            "dispatcher.dispatch.resolveContext",
            "resolveContext must be a function returning invocation-scoped context",
          );
        }
        const context: Context = await resolveContext();

        enteredDispatch = true;
        const outcome = await handoff.invoke(invocation, context);
        return Object.freeze({ kind: "outcome" as const, outcome });
      } catch (error) {
        return Object.freeze({
          kind: "rejection" as const,
          rejection: rejectionFromError(error, enteredDispatch),
        });
      }
    },
  });
}

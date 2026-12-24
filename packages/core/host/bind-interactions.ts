import { compileInteractions } from "./compile";
import { snapshotDefinitions } from "./definition-snapshot";
import { implementInteractions } from "./implement";
import { installInteractions } from "./install";
import { directRealizationIds } from "./direct";
import { realizeHostRequest, type HostRequest } from "./host-requests";
import { realizeDirect, type RealizationMap } from "./realizations";
import { projectInteractions } from "./projection";
import { bindProjection } from "./binding";
import { namedCallers, namedTryCallers } from "./named-callers";
import {
  snapshotAuditSink,
  snapshotSeamTap,
  validateHostStamp,
  validateTapTiming,
  type AuditSink,
  type SeamTap,
  type TapTiming,
} from "./seam-tap";
import type {
  CreateHostCallers,
  CreateHostIssue,
  CreateHostOptions,
  CreateHostResult,
  ExactCallerAliases,
  ContextFromHandlers,
  ContextInferringHandlers,
  CompatibleHandlerContexts,
  CompatibleRequestContexts,
  HostRequests,
} from "./bind-interactions-types";
import type {
  CompiledInteractions,
  InteractionDefinitions,
  ProjectionSelection,
  ProjectionSelections,
} from "./types";

export class CreateHostError extends Error {
  readonly issues: readonly CreateHostIssue[];

  constructor(issues: readonly CreateHostIssue[]) {
    super(`Could not bind ${issues.length} caller${issues.length === 1 ? "" : "s"}`);
    this.name = "CreateHostError";
    this.issues = Object.freeze(issues.map((issue) => Object.freeze({ ...issue })));
  }
}

type OwnDataRecord = Record<string, unknown>;

function ownDataRecord(value: unknown, path: string): OwnDataRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${path} must be a plain record`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${path} must use a plain-object prototype`);
  }
  const copy: OwnDataRecord = Object.create(null) as OwnDataRecord;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      throw new TypeError(`${path} must contain only enumerable string data properties`);
    }
    Object.defineProperty(copy, key, {
      value: descriptor.value,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(copy);
}

function exactKeys(
  record: OwnDataRecord,
  expected: readonly string[],
  path: string,
  optional: readonly string[] = [],
): void {
  const keys = Object.keys(record);
  const missing = expected.some((key) => !keys.includes(key));
  const extra = keys.some((key) => !expected.includes(key) && !optional.includes(key));
  if (missing || extra) {
    throw new TypeError(`${path} must contain exactly: ${expected.join(", ")}`);
  }
}

function snapshotAliases(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value)) throw new TypeError(`${path} must be an array`);
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== value.length + 1 ||
    keys.some((key) => key !== "length" &&
      (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/u.test(key)))
  ) {
    throw new TypeError(`${path} must be a dense array without extra properties`);
  }
  const aliases: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor) || typeof descriptor.value !== "string") {
      throw new TypeError(`${path}[${index}] must be an enumerable string data property`);
    }
    if (aliases.includes(descriptor.value)) throw new TypeError(`${path} contains duplicate alias ${descriptor.value}`);
    aliases.push(descriptor.value);
  }
  return Object.freeze(aliases);
}

type CallerSnapshot = Readonly<{
  direct: readonly string[];
  request: readonly string[];
  admit: (actor: unknown) => boolean | PromiseLike<boolean>;
  trustTier?: string;
}>;

function snapshotCallers(value: unknown): Readonly<{
  callers: Readonly<Record<string, CallerSnapshot>>;
  issues: readonly CreateHostIssue[];
}> {
  const callers = ownDataRecord(value, "callers");
  const snapshot: Record<string, CallerSnapshot> = Object.create(null) as Record<string, CallerSnapshot>;
  const issues: CreateHostIssue[] = [];
  for (const name of Object.keys(callers)) {
    try {
      const config = ownDataRecord(callers[name], `callers.${name}`);
      exactKeys(config, ["direct", "admit"], `callers.${name}`, ["request", "trustTier"]);
      const direct = snapshotAliases(config.direct, `callers.${name}.direct`);
      const request = config.request === undefined ? [] : snapshotAliases(config.request, `callers.${name}.request`);
      if (typeof config.admit !== "function") {
        throw new TypeError(`callers.${name}.admit must be a function`);
      }
      const trustTier = validateHostStamp(
        config.trustTier as string | undefined,
        `callers.${name}.trustTier`,
      );
      Object.defineProperty(snapshot, name, {
        value: Object.freeze({
          direct,
          request,
          admit: config.admit as CallerSnapshot["admit"],
          ...(trustTier === undefined ? {} : { trustTier }),
        }),
        enumerable: true,
        configurable: false,
        writable: false,
      });
    } catch (cause) {
      issues.push(Object.freeze({ caller: name, cause }));
    }
  }
  return Object.freeze({ callers: Object.freeze(snapshot), issues: Object.freeze(issues) });
}

function defineValue(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: false,
    writable: false,
  });
}

/** An operation with a request function can leave out its handler. Every other one needs it. */
function realizeWithRequests<Definitions extends InteractionDefinitions, Context>(
  compiled: CompiledInteractions<Definitions>,
  handlers: OwnDataRecord,
  requests: OwnDataRecord,
  directIds: Readonly<Record<string, Readonly<{ direct: string }>>>,
  realizationVersion: string,
): RealizationMap<Definitions, Context> {
  for (const [name, record] of [["handlers", handlers], ["requests", requests]] as const) {
    const unknown = Object.keys(record).find((alias) => !Object.hasOwn(directIds, alias));
    if (unknown !== undefined) throw new TypeError(`${name} contains unknown interaction alias ${unknown}`);
  }
  const realizations: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [alias, id] of Object.entries(directIds)) {
    const handler = handlers[alias];
    const request = requests[alias];
    if (handler === undefined && request === undefined) {
      throw new TypeError(`${alias} needs a handler or a request function`);
    }
    if (handler !== undefined && typeof handler !== "function") {
      throw new TypeError(`handlers.${alias} must be a function`);
    }
    defineValue(realizations, alias, Object.freeze({
      ...(handler === undefined ? {} : { direct: realizeDirect(handler as (...args: any[]) => unknown, id.direct) }),
      ...(request === undefined ? {} : {
        request: realizeHostRequest(
          compiled,
          alias,
          request as HostRequest<any, Context>,
          `${compiled.handles[alias]!.interactionId}:request:${realizationVersion}`,
          `requests.${alias}`,
        ),
      }),
    }));
  }
  return Object.freeze(realizations) as RealizationMap<Definitions, Context>;
}

/** Compile, install, project, and bind named callers through Boundary's native pipeline. */
export function createHost<
  const Definitions extends InteractionDefinitions,
  const Handlers extends ContextInferringHandlers<Definitions>,
  const Callers extends CreateHostCallers<Definitions, ContextFromHandlers<Definitions, Handlers, Requests>>,
  const Requests extends HostRequests<Definitions> = {},
>(
  definitions: Definitions,
  options: Omit<CreateHostOptions<Definitions, ContextFromHandlers<Definitions, Handlers, Requests>, Callers>, "handlers" | "requests" | "callers"> & {
    readonly handlers: Handlers & Record<Exclude<keyof Handlers, keyof Definitions>, never> & CompatibleHandlerContexts<Definitions, Handlers, Requests>;
    readonly requests?: Requests & CompatibleRequestContexts<Definitions, Handlers, Requests>;
    readonly callers: Callers & ExactCallerAliases<Definitions, Callers>;
  },
): CreateHostResult<Definitions, ContextFromHandlers<Definitions, Handlers, Requests>, Callers>;
export function createHost<
  const Definitions extends InteractionDefinitions,
  Context,
  const Callers extends CreateHostCallers<Definitions, Context> = CreateHostCallers<Definitions, Context>,
>(
  definitions: Definitions,
  options: unknown,
): CreateHostResult<Definitions, Context, Callers> {
  const copiedOptions = ownDataRecord(options, "options");
  exactKeys(
    copiedOptions,
    ["installationId", "realizationVersion", "handlers", "callers"],
    "options",
    ["requests", "schemas", "tap", "tapTiming", "audit", "trustTier"],
  );
  const installationId = copiedOptions.installationId;
  const realizationVersion = copiedOptions.realizationVersion;
  if (typeof installationId !== "string" || typeof realizationVersion !== "string") {
    throw new TypeError("installationId and realizationVersion must be strings");
  }
  const tap = snapshotSeamTap(copiedOptions.tap as SeamTap | undefined);
  const tapTiming = validateTapTiming(copiedOptions.tapTiming as TapTiming | undefined);
  const audit = snapshotAuditSink(copiedOptions.audit as AuditSink<Context> | undefined);
  const hostTrustTier = validateHostStamp(
    copiedOptions.trustTier as string | undefined,
    "trustTier",
  );
  const handlers = ownDataRecord(copiedOptions.handlers, "handlers");
  const requests = copiedOptions.requests === undefined
    ? undefined
    : ownDataRecord(copiedOptions.requests, "requests");
  const callerSnapshot = snapshotCallers(copiedOptions.callers);
  const callerSnapshots = callerSnapshot.callers;
  const definitionSnapshot = snapshotDefinitions(definitions) as Definitions;
  const aliases = Object.keys(definitionSnapshot);
  const preflightIssues: CreateHostIssue[] = [...callerSnapshot.issues];
  for (const [name, caller] of Object.entries(callerSnapshots)) {
    for (const mode of ["direct", "request"] as const) {
      const unknown = caller[mode].find((alias) => !aliases.includes(alias));
      if (unknown !== undefined) {
        preflightIssues.push(Object.freeze({
          caller: name,
          cause: new TypeError(`callers.${name}.${mode} contains unknown interaction alias ${unknown}`),
        }));
      }
    }
  }
  const issues: CreateHostIssue[] = [...preflightIssues, ...Object.entries(callerSnapshots)
    .filter(([, caller]) => caller.direct.includes("then") || caller.request.includes("then"))
    .map(([name]) => ({
      caller: name,
      cause: new TypeError('interaction alias "then" cannot be exposed as a named async method'),
    }))];
  if (issues.length > 0) throw new CreateHostError(issues);

  const compiled = compileInteractions(
    definitionSnapshot,
    copiedOptions.schemas === undefined
      ? undefined
      : { schemas: copiedOptions.schemas as never },
  );
  const realizationIds = directRealizationIds(compiled, realizationVersion);
  const installed = requests === undefined
    ? installInteractions(compiled, {
        installationId,
        implementations: implementInteractions(
          definitionSnapshot as Definitions,
          handlers as never,
        ) as import("./types").InteractionImplementations<Definitions, Context>,
        realizationIds,
      })
    : installInteractions<Definitions, Context>(compiled, {
        installationId,
        realizations: realizeWithRequests(compiled, handlers, requests, realizationIds, realizationVersion),
      });

  const projections: Record<string, import("./types").Projection<ProjectionSelections>> = Object.create(null) as Record<string, import("./types").Projection<ProjectionSelections>>;
  const bindings: Record<string, import("./types").ProjectionBinding<any, Context>> = Object.create(null) as Record<string, import("./types").ProjectionBinding<any, Context>>;
  const controllers: Record<string, import("./types").BindingController> = Object.create(null) as Record<string, import("./types").BindingController>;
  try {
    const outcomes = Object.entries(callerSnapshots).map(([name, caller]) => {
        try {
          const selection: Record<string, ProjectionSelection> =
            Object.create(null) as Record<string, ProjectionSelection>;
          for (const alias of new Set([...caller.direct, ...caller.request])) {
            const modes = (["direct", "request"] as const).filter((mode) => caller[mode].includes(alias));
            defineValue(selection, alias, Object.freeze({
              interaction: compiled.handles[alias],
              modes: Object.freeze(modes),
            }));
          }
          const projection = projectInteractions(compiled, selection);
          const trustTier = caller.trustTier ?? hostTrustTier;
          const bound = bindProjection(projection, installed.installation, {
            admit: async ({ context }) =>
              (await caller.admit(context)) === true
                ? { decision: "allow" as const }
                : { decision: "deny" as const, reason: "denied" },
            ...(tap === undefined ? {} : { tap }),
            ...(tapTiming === undefined ? {} : { tapTiming }),
            ...(audit === undefined ? {} : { audit }),
            ...(trustTier === undefined ? {} : { trustTier }),
            callerName: name,
          });
          if (bound.status === "unrealized") {
            return { name, projection, issue: bound.report };
          }
          return {
            name,
            projection,
            binding: bound.binding,
            controller: bound.controller,
          };
        } catch (cause) {
          return { name, cause };
        }
      });

    for (const outcome of outcomes) {
      if ("cause" in outcome) {
        issues.push({ caller: outcome.name, cause: outcome.cause });
      } else if ("issue" in outcome) {
        issues.push({ caller: outcome.name, cause: outcome.issue });
      } else {
        defineValue(projections, outcome.name, outcome.projection);
        defineValue(bindings, outcome.name, outcome.binding);
        defineValue(controllers, outcome.name, outcome.controller);
      }
    }
    if (issues.length > 0) {
      throw new CreateHostError(issues);
    }

    const frozenProjections = Object.freeze(projections);
    const frozenBindings = Object.freeze(bindings);
    const frozenControllers = Object.freeze(controllers);
    const callers = namedCallers<Definitions, Context, Callers>(
      callerSnapshots as Callers,
      frozenProjections,
      frozenBindings,
    );
    const tryCallers = namedTryCallers<Definitions, Context, Callers>(callerSnapshots as Callers, frozenBindings);
    return Object.freeze({
      compiled,
      installation: installed.installation,
      installationController: installed.controller,
      projections: frozenProjections,
      bindings: frozenBindings,
      bindingControllers: frozenControllers,
      callers,
      tryCallers,
    }) as CreateHostResult<Definitions, Context, Callers>;
  } catch (cause) {
    for (const controller of Object.values(controllers)) controller.revoke();
    installed.controller.revoke();
    throw cause;
  }
}

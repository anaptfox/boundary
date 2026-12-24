import type {
  DefinitionArity,
  DefinitionInput,
  DefinitionOutput,
  InteractionDefinitions,
  ImplementationMap,
  HandlesOf,
  Projection,
  ProjectionSelection,
  ProjectedHandles,
  ProjectionBinding,
  MaybePromise,
  SchemaAdapter,
} from "./types";
import type { DirectOutcome } from "./caller-outcomes";
import type { HostRequest } from "./host-requests";
import type { AuditSink, SeamTap, TapTiming } from "./seam-tap";

export type CreateHostCallerConfig<Context, Alias extends string> = Readonly<{
  direct: readonly Alias[];
  /** Operations this caller can ask for. The host's `requests` function records each one. */
  request?: readonly Alias[];
  admit: (actor: Context) => boolean | PromiseLike<boolean>;
  trustTier?: string;
}>;

export type CreateHostCallers<
  Definitions extends InteractionDefinitions,
  Context,
> = Readonly<Record<string, CreateHostCallerConfig<Context, keyof Definitions & string>>>;

export type NamedCallArguments<Definition, Context> = DefinitionArity<Definition> extends 0
  ? [Context] extends [void]
    ? readonly []
    : readonly [actor: Context]
  : [Context] extends [void]
    ? readonly [input: DefinitionInput<Definition>]
    : readonly [input: DefinitionInput<Definition>, actor: Context];

export type NamedInteractionMethod<Definition, Context> = (
  ...args: NamedCallArguments<Definition, Context>
) => Promise<DefinitionOutput<Definition>>;

export type NamedCallerMethods<
  Definitions extends InteractionDefinitions,
  Context,
  Aliases extends readonly (keyof Definitions & string)[],
> = Readonly<{
  [Alias in Aliases[number]]: NamedInteractionMethod<Definitions[Alias], Context>;
}>;

export type NamedCallers<
  Definitions extends InteractionDefinitions,
  Context,
  Callers extends Readonly<Record<string, { readonly direct: readonly (keyof Definitions & string)[] }>>,
> = Readonly<{
  [Name in keyof Callers]: Callers[Name] extends { readonly direct: infer Aliases extends readonly (keyof Definitions & string)[] }
    ? NamedCallerMethods<Definitions, Context, Aliases>
    : never;
}>;

export type NamedTryCallers<Definitions extends InteractionDefinitions, Context, Callers extends Readonly<Record<string, { readonly direct: readonly (keyof Definitions & string)[] }>>> = Readonly<{
  [Name in keyof Callers]: Callers[Name] extends { readonly direct: infer Aliases extends readonly (keyof Definitions & string)[] }
    ? Readonly<{ [Alias in Aliases[number]]: (...args: NamedCallArguments<Definitions[Alias], Context>) => Promise<DirectOutcome<DefinitionOutput<Definitions[Alias]>, import("./types").DefinitionErrors<Definitions[Alias]>>> }>
    : never;
}>;

/** Request functions by alias. An operation listed here does not need a handler. */
export type HostRequests<Definitions extends InteractionDefinitions, Context = any> = {
  readonly [Alias in keyof Definitions]?: HostRequest<Definitions[Alias], Context>;
};

type RequestAliases<Definitions extends InteractionDefinitions, Caller> =
  Caller extends { readonly request: infer Aliases extends readonly (keyof Definitions & string)[] } ? Aliases : readonly [];

export type CallerSelections<
  Definitions extends InteractionDefinitions,
  Aliases extends readonly (keyof Definitions & string)[],
  Requests extends readonly (keyof Definitions & string)[] = readonly [],
> = Readonly<{
  [Alias in Aliases[number] | Requests[number]]: ProjectionSelection<
    HandlesOf<Definitions>[Alias],
    Alias extends Aliases[number]
      ? Alias extends Requests[number] ? readonly ["direct", "request"] : readonly ["direct"]
      : readonly ["request"]
  >;
}>;

export type CallerProjection<
  Definitions extends InteractionDefinitions,
  Aliases extends readonly (keyof Definitions & string)[],
  Requests extends readonly (keyof Definitions & string)[] = readonly [],
> = Projection<CallerSelections<Definitions, Aliases, Requests>>;

export type CreateHostResult<
  Definitions extends InteractionDefinitions,
  Context,
  Callers extends Readonly<Record<string, { readonly direct: readonly (keyof Definitions & string)[] }>>,
> = Readonly<{
  compiled: import("./types").CompiledInteractions<Definitions>;
  installation: import("./types").InteractionInstallation<Context>;
  installationController: import("./types").InstallationController;
  projections: Readonly<{
    [Name in keyof Callers]: Callers[Name] extends { readonly direct: infer Aliases extends readonly (keyof Definitions & string)[] }
      ? CallerProjection<Definitions, Aliases, RequestAliases<Definitions, Callers[Name]>>
      : never;
  }>;
  bindings: Readonly<{
    [Name in keyof Callers]: Callers[Name] extends { readonly direct: infer Aliases extends readonly (keyof Definitions & string)[] }
      ? ProjectionBinding<ProjectedHandles<CallerSelections<Definitions, Aliases, RequestAliases<Definitions, Callers[Name]>>>, Context>
      : never;
  }>;
  bindingControllers: Readonly<Record<keyof Callers & string, import("./types").BindingController>>;
  callers: NamedCallers<Definitions, Context, Callers>;
  tryCallers: NamedTryCallers<Definitions, Context, Callers>;
}>;

export interface CreateHostIssue {
  readonly caller: string;
  readonly cause: unknown;
}

export interface CreateHostOptions<
  Definitions extends InteractionDefinitions,
  Context,
  Callers extends CreateHostCallers<Definitions, Context> = CreateHostCallers<Definitions, Context>,
> {
  readonly installationId: string;
  readonly realizationVersion: string;
  readonly handlers: ImplementationMap<Definitions, Context>;
  readonly requests?: HostRequests<Definitions, Context>;
  readonly callers: Callers;
  readonly schemas?: readonly SchemaAdapter<any>[];
  readonly tap?: SeamTap;
  readonly tapTiming?: TapTiming;
  readonly audit?: AuditSink<Context>;
  readonly trustTier?: string;
}

export type ExactCallerAliases<
  Definitions extends InteractionDefinitions,
  Callers extends CreateHostCallers<Definitions, any>,
> = {
  readonly [Name in keyof Callers]: Callers[Name] extends { readonly direct: infer Aliases extends readonly string[] }
    ? Exclude<Aliases[number] | (Callers[Name] extends { readonly request: infer Requests extends readonly string[] } ? Requests[number] : never), keyof Definitions> extends never ? unknown : never
    : never;
};

type ExplicitHandlerContext<Definition, Handler> = DefinitionArity<Definition> extends 0
  ? Parameters<Extract<Handler, (...args: any[]) => unknown>> extends readonly [infer Context, ...unknown[]]
    ? Context
    : never
  : Parameters<Extract<Handler, (...args: any[]) => unknown>> extends readonly [unknown, infer Context, ...unknown[]]
    ? Context
    : never;

type HandlerContext<Definition, Handler> = [ExplicitHandlerContext<Definition, Handler>] extends [never]
  ? void
  : ExplicitHandlerContext<Definition, Handler>;

type ExplicitRequestContext<Request> = Request extends { readonly request: (...args: infer Args) => unknown }
  ? Args extends readonly [unknown, infer Context, ...unknown[]]
    // An unannotated context is `any`. It must not widen the context the handlers declare.
    ? 0 extends 1 & Context ? never : Context
    : never
  : never;

export type ContextFromHandlers<
  Definitions extends InteractionDefinitions,
  Handlers,
  Requests = {},
> = Exclude<{
  [Alias in keyof Definitions]:
    | (Alias extends keyof Handlers ? HandlerContext<Definitions[Alias], Handlers[Alias]> : never)
    | (Alias extends keyof Requests ? ExplicitRequestContext<Requests[Alias]> : never);
}[keyof Definitions], void> extends infer Context
  ? [Context] extends [never] ? void : Context
  : void;

type CompatibleContext<Definition, Handler, Context> =
  [ExplicitHandlerContext<Definition, Handler>] extends [never]
    ? unknown
    : [Context] extends [ExplicitHandlerContext<Definition, Handler>]
      ? unknown
      : never;

export type CompatibleHandlerContexts<
  Definitions extends InteractionDefinitions,
  Handlers,
  Requests = {},
> = {
  readonly [Alias in keyof Definitions as Alias extends keyof Requests ? never : Alias]: CompatibleContext<
    Definitions[Alias],
    Handlers[Alias & keyof Handlers],
    ContextFromHandlers<Definitions, Handlers, Requests>
  >;
} & {
  readonly [Alias in keyof Definitions as Alias extends keyof Requests ? Alias : never]?: CompatibleContext<
    Definitions[Alias],
    Handlers[Alias & keyof Handlers],
    ContextFromHandlers<Definitions, Handlers, Requests>
  >;
};

export type CompatibleRequestContexts<Definitions extends InteractionDefinitions, Handlers, Requests> = {
  readonly [Alias in keyof Requests]: Alias extends keyof Definitions
    ? [ExplicitRequestContext<Requests[Alias]>] extends [never]
      ? unknown
      : [ContextFromHandlers<Definitions, Handlers, Requests>] extends [ExplicitRequestContext<Requests[Alias]>] ? unknown : never
    : never;
};

type ContextInferringHandler<Definition> = DefinitionArity<Definition> extends 0
  ? (actor: any) => MaybePromise<DefinitionOutput<Definition>>
  : (input: DefinitionInput<Definition>, actor: any) => MaybePromise<DefinitionOutput<Definition>>;

export type ContextInferringHandlers<Definitions extends InteractionDefinitions> = {
  readonly [Alias in keyof Definitions]?: ContextInferringHandler<Definitions[Alias]>;
};

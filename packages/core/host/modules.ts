import { compileInteractions } from "./compile";
import { installInteractions } from "./install";
import { realizeDirect, realizeRequest, type DirectRealization, type RequestRealization } from "./realizations";
import { createControlRequestContributions } from "./request-contributions";
import { projectInteractions } from "./projection";
import { bindProjection } from "./binding";
import type {
  AnyInteractionDefinition,
  DefinitionArity,
  DefinitionInput,
  DefinitionErrors,
  Projection,
  MaybePromise,
  DefinitionOutput,
  InteractionDefinitions,
  InteractionMode,
  ProjectedInteractionHandle,
  ProjectionBinding,
  ProjectionSelection,
} from "./types";
import type { ControlRequestContributionSource } from "./request-contributions";
import type { DirectOutcome, RequestOutcome } from "./caller-outcomes";
import type { JsonValue } from "@foxworth/boundary/program";

export type ModuleSelection<Definitions extends InteractionDefinitions,
  Direct extends readonly (keyof Definitions & string)[],
  Request extends readonly (keyof Definitions & string)[]> = Readonly<{
    definitions: Definitions;
    direct: Direct;
    request: Request;
  }>;

type ModesFor<SelectionType> = SelectionType extends ModuleSelection<any, infer D, infer R>
  ? { readonly [A in D[number] | R[number]]: A extends D[number] ? A extends R[number] ? "direct" | "request" : "direct" : "request" }
  : never;

type ModuleArguments<Definition> = DefinitionArity<Definition> extends 0 ? readonly [] : readonly [input: DefinitionInput<Definition>];
type RequestInstallSource<Definition extends AnyInteractionDefinition, Context> = Omit<ControlRequestContributionSource<Definition, Context>, "interaction"> & Readonly<{ interaction?: never }>;
type ModuleRequestSources<Definitions extends InteractionDefinitions, Context> = Partial<{ [Alias in keyof Definitions]: RequestInstallSource<Definitions[Alias], Context> }>;
type ModuleHandlerMap<Definitions extends InteractionDefinitions, Context> = {
  readonly [A in keyof Definitions]?: (...args: [...ModuleArguments<Definitions[A]>, context: Context]) => MaybePromise<DefinitionOutput<Definitions[A]>>;
};

type ModuleCaller<Definitions extends InteractionDefinitions, Selected> = Readonly<{
  direct: Readonly<{
    [Alias in keyof ModesFor<Selected> as Extract<ModesFor<Selected>[Alias], "direct"> extends never ? never : Alias]:
      (...args: ModuleArguments<Definitions[Alias & keyof Definitions]>) => Promise<DirectOutcome<DefinitionOutput<Definitions[Alias & keyof Definitions]>, DefinitionErrors<Definitions[Alias & keyof Definitions]>>>;
  }>;
  request: Readonly<{
    [Alias in keyof ModesFor<Selected> as Extract<ModesFor<Selected>[Alias], "request"> extends never ? never : Alias]:
      (...args: ModuleArguments<Definitions[Alias & keyof Definitions]>) => Promise<RequestOutcome<JsonValue>>;
  }>;
  handles: Readonly<Record<string, ProjectedInteractionHandle>>;
}>;

type ConnectedCallers<Installs extends ModuleInstalls, Callers> = {
  readonly [Caller in keyof Callers]: Callers[Caller] extends { readonly select: infer Selections extends ModuleSelections }
    ? { readonly [Module in keyof Selections]: ModuleCaller<Installs[Module & keyof Installs]["definitions"], Selections[Module]> }
    : never;
};

export interface ModuleInstallation<Definitions extends InteractionDefinitions, Context> {
  readonly definitions: Definitions;
  readonly handlers: ModuleHandlerMap<Definitions, Context>;
  readonly requests: ModuleRequestSources<Definitions, Context>;
}

export interface BoundaryModule<Definitions extends InteractionDefinitions> {
  readonly definitions: Definitions;
  select<const Direct extends readonly (keyof Definitions & string)[] = readonly [], const Request extends readonly (keyof Definitions & string)[] = readonly []>(
    selection: Readonly<{ direct?: Direct; request?: Request }>,
  ): ModuleSelection<Definitions, NoInfer<Direct>, NoInfer<Request>>;
  install<Context = unknown>(options: Readonly<{
    handlers?: ModuleHandlerMap<Definitions, Context>;
    requests?: ModuleRequestSources<Definitions, Context>;
  }>): ModuleInstallation<Definitions, NoInfer<Context>>;
}

/** Declare reusable interactions once; selections only describe the exposed modes. */
export function defineModule<const Definitions extends InteractionDefinitions>(
  definitions: Definitions,
): BoundaryModule<Definitions> {
  if (definitions === null || typeof definitions !== "object" || Array.isArray(definitions)) {
    throw new TypeError("module definitions must be a record");
  }
  const keys = Reflect.ownKeys(definitions);
  if (keys.some(key => typeof key !== "string")) throw new TypeError("module aliases must be strings");
  const snapshot: Record<string, AnyInteractionDefinition> = Object.create(null);
  for (const key of keys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(definitions, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw new TypeError("module definitions must contain enumerable data properties");
    snapshot[key] = descriptor.value as AnyInteractionDefinition;
  }
  const frozen = Object.freeze(snapshot) as Definitions;
  return Object.freeze({
    definitions: frozen,
    select(selection: Readonly<{ direct?: readonly string[]; request?: readonly string[] }>) {
      const direct = [...(selection.direct ?? [])];
      const request = [...(selection.request ?? [])];
      const aliases = new Set(Object.keys(frozen));
      for (const alias of [...direct, ...request]) {
        if (!aliases.has(alias)) throw new TypeError(`module selection contains unknown alias ${alias}`);
      }
      if (new Set(direct).size !== direct.length || new Set(request).size !== request.length) {
        throw new TypeError("module selections cannot repeat aliases");
      }
      return Object.freeze({ definitions: frozen, direct: Object.freeze(direct), request: Object.freeze(request) });
    },
    install<Context = unknown>(options: Readonly<{ handlers?: ModuleHandlerMap<Definitions, Context>; requests?: ModuleRequestSources<Definitions, Context> }>) {
      const handlers = Object.freeze(Object.assign(Object.create(null), options.handlers));
      const requests = Object.freeze(Object.assign(Object.create(null), options.requests));
      for (const alias of [...Object.keys(handlers), ...Object.keys(requests)]) {
        if (!Object.hasOwn(frozen, alias)) throw new TypeError(`unknown module alias ${alias}`);
      }
      return Object.freeze({ definitions: frozen, handlers, requests });
    },
  }) as BoundaryModule<Definitions>;
}

type ModuleSelections = Readonly<Record<string, ModuleSelection<any, readonly string[], readonly string[]>>>;
type ModuleInstalls = Readonly<Record<string, ModuleInstallation<any, any>>>;
type HostContext<I extends ModuleInstalls> = {
  [K in keyof I]: I[K] extends ModuleInstallation<infer _D, infer C> ? (context: C) => void : never
}[keyof I] extends (context: infer C) => void ? C : never;
type AdmissionInput<Context> = Readonly<{
  module: string;
  interaction: string;
  mode: InteractionMode;
  input: unknown;
  context: Context;
}>;
type CallerConfigMap<Context> = Readonly<Record<string, Readonly<{
  select: ModuleSelections;
  admit: (call: AdmissionInput<Context>) => boolean | PromiseLike<boolean>;
}>>>;

function keyFor(module: string, alias: string): string { return `${module}__${alias}`; }

/** Compile, install, select, and bind independent modules through the native Host lifecycle. */
export function createModuleHost<const Installs extends ModuleInstalls,
  const Callers extends CallerConfigMap<HostContext<Installs>>>(
  options: Readonly<{
    installationId: string;
    realizationVersion: string;
    modules: Installs;
    callers: Callers;
  }>,
): Readonly<{
  compiled: ReturnType<typeof compileInteractions<InteractionDefinitions>>;
  installation: import("./types").InteractionInstallation<HostContext<Installs>>;
  installationController: import("./types").InstallationController;
  projections: Readonly<Record<string, Readonly<Record<string, Projection>>>>;
  bindings: Readonly<Record<string, Readonly<Record<string, ProjectionBinding<any, HostContext<Installs>>>>>>;
  connect<Caller extends keyof Callers & string>(caller: Caller, context: HostContext<Installs>): ConnectedCallers<Installs, Callers>[Caller];
  revoke(): void;
}> {
  type Context = HostContext<Installs>;
  const modules = options.modules;
  const names = Object.keys(modules);
  if (!names.length) throw new TypeError("at least one module must be installed");
  const definitions: Record<string, AnyInteractionDefinition> = Object.create(null);
  const handlerMap: Record<string, (...args: any[]) => unknown> = Object.create(null);
  const requestSources: Record<string, RequestInstallSource<AnyInteractionDefinition, Context>> = Object.create(null);
  const aliasOwners = new Map<string, { module: string; alias: string }>();
  for (const moduleName of names) {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(moduleName)) throw new TypeError(`invalid module name ${moduleName}`);
    const installed = modules[moduleName]!;
    for (const [alias, definition] of Object.entries(installed.definitions)) {
      const composite = keyFor(moduleName, alias);
      if (Object.hasOwn(definitions, composite)) throw new TypeError(`duplicate namespaced alias ${composite}`);
      definitions[composite] = definition as AnyInteractionDefinition;
      aliasOwners.set(composite, { module: moduleName, alias });
      const handler = installed.handlers[alias];
      if (handler !== undefined) handlerMap[composite] = handler;
      const request = installed.requests[alias];
      if (request !== undefined) requestSources[composite] = request;
    }
  }
  const compiled = compileInteractions(definitions);
  type Entry = { direct?: DirectRealization<AnyInteractionDefinition, Context>; request?: RequestRealization<AnyInteractionDefinition, Context> };
  const realizationEntries: Record<string, Entry> = Object.create(null);
  for (const [alias, owner] of aliasOwners) {
    const entry: Entry = {};
    const handler = handlerMap[alias];
    if (handler) entry.direct = realizeDirect<AnyInteractionDefinition, Context>(handler, `${options.installationId}:${owner.module}:${owner.alias}:direct:${options.realizationVersion}`);
    const source = requestSources[alias];
    if (source) {
      const contribution = createControlRequestContributions<typeof definitions, Context>(compiled, {
        [alias]: { ...source, interaction: compiled.handles[alias]! },
      });
      entry.request = realizeRequest(contribution, `${options.installationId}:${owner.module}:${owner.alias}:request:${options.realizationVersion}`);
    }
    realizationEntries[alias] = entry;
  }
  const installed = installInteractions<typeof definitions, Context>(compiled, {
    installationId: options.installationId,
    realizations: realizationEntries,
  });
  const bindings: Record<string, Record<string, ProjectionBinding<any, Context>>> = Object.create(null);
  const projections: Record<string, Record<string, Projection>> = Object.create(null);
  const bindingControllers: Array<{ revoke(): boolean }> = [];
  for (const [callerName, caller] of Object.entries(options.callers)) {
    const admit = caller.admit;
    if (typeof admit !== "function") throw new TypeError("caller admission is required");
    const callerBindings: Record<string, ProjectionBinding<any, Context>> = Object.create(null);
    const callerProjections: Record<string, Projection> = Object.create(null);
    for (const [moduleName, selected] of Object.entries(caller.select)) {
      const installedModule = modules[moduleName];
      if (!installedModule || selected.definitions !== installedModule.definitions) {
        throw new TypeError(`caller ${callerName}.${moduleName} selects a foreign module declaration`);
      }
      const selection: Record<string, ProjectionSelection> = Object.create(null);
      for (const mode of ["direct", "request"] as const) {
        for (const alias of selected[mode]) {
          const composite = keyFor(moduleName, alias);
          const handle = compiled.handles[composite];
          const current = selection[alias]?.modes ?? [];
          selection[alias] = Object.freeze({ interaction: handle, modes: Object.freeze([...current, mode]) });
        }
      }
      const projection = projectInteractions(compiled, selection);
      const bound = bindProjection<any, Context>(projection, installed.installation, { admit: async request =>
        (await admit(Object.freeze({ module: moduleName, interaction: request.handle.interactionId, mode: request.mode, input: request.input, context: request.context }))) === true
          ? { decision: "allow" as const } : { decision: "deny" as const, reason: "denied" },
      });
      if (bound.status === "unrealized") throw new TypeError(`caller ${callerName}.${moduleName} selects unavailable modes`);
      callerBindings[moduleName] = bound.binding;
      callerProjections[moduleName] = projection;
      bindingControllers.push(bound.controller);
    }
    bindings[callerName] = Object.freeze(callerBindings);
    projections[callerName] = Object.freeze(callerProjections);
  }
  const connect = (callerName: keyof Callers & string, context: Context) => {
    if (!Object.hasOwn(bindings, callerName)) throw new TypeError(`unknown caller ${callerName}`);
    const api: Record<string, object> = Object.create(null);
    for (const [moduleName, binding] of Object.entries(bindings[callerName]!)) {
      const projection = projections[callerName]![moduleName]!;
      type ResultMethod = (...args: unknown[]) => Promise<unknown>;
      const caller = binding.connect();
      const direct: Record<string, ResultMethod> = Object.create(null);
      const request: Record<string, ResultMethod> = Object.create(null);
      for (const alias of Object.keys(projection.handles)) {
        const modes = projection.handles[alias]!.modes;
        const handle = projection.handles[alias]!;
        const contextual = (method: typeof caller.try[string] | typeof caller.tryRequest[string]) => (...args: unknown[]) => {
          const expected = handle.inputArity === 0 ? 0 : 1;
          if (args.length !== expected) throw new TypeError(`expected ${expected} argument${expected === 1 ? "" : "s"}`);
          return Reflect.apply(method, undefined, [...args, context]) as Promise<unknown>;
        };
        if (modes.includes("direct")) direct[alias] = contextual(caller.try[alias]!);
        if (modes.includes("request")) request[alias] = contextual(caller.tryRequest[alias]!);
      }
      api[moduleName] = Object.freeze({ direct: Object.freeze(direct), request: Object.freeze(request), handles: projection.handles });
    }
    return Object.freeze(api) as ConnectedCallers<Installs, Callers>[typeof callerName];
  };
  return Object.freeze({
    compiled, installation: installed.installation, installationController: installed.controller,
    projections: Object.freeze(projections), bindings: Object.freeze(bindings), connect,
    revoke() { for (const controller of bindingControllers) controller.revoke(); installed.controller.revoke(); },
  });
}

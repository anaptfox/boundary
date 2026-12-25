import type {
  InteractionMode,
  ProjectedInteractionHandle,
  ProjectionBinding,
} from "@foxworth/boundary";
import { createCheckedHandoff } from "@foxworth/boundary/handoff";
import {
  initTRPC,
  type AnyRouter,
  type TRPCBuiltRouter,
  type TRPCDefaultErrorShape,
  type TRPCMutationProcedure,
  type TRPCQueryProcedure,
  type TRPCRouterRecord,
} from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { AdapterError } from "@foxworth/boundary/handoff";
import type { HttpHandler } from "@foxworth/boundary/http";
import type {
  HandoffResult,
  InteractionInput,
  InteractionOutput,
  RemoteCallResult,
} from "@foxworth/boundary/handoff";
import {
  compileExposure,
  faultResult,
  invokePreparedInteraction,
  prepareExposedInteraction,
  sanitizedInternalResult,
} from "#handoff/internal";
import {
  modeForHandle,
  interactionKey,
  snapshotProjectedHandle,
  type AnyProjectedInteractionHandle,
} from "@foxworth/boundary/handoff";

export type TrpcProcedureKind = "query" | "mutation";

export type TrpcProcedure<
  Handle extends AnyProjectedInteractionHandle = AnyProjectedInteractionHandle,
  Name extends string = string,
  Kind extends TrpcProcedureKind = TrpcProcedureKind,
  Mode extends InteractionMode = InteractionMode,
> = Readonly<{
  handle: Handle;
  mode: Mode;
  name: Name;
  kind: Kind;
}>;

type ProcedureOptions = Readonly<{
  name?: string;
  kind: TrpcProcedureKind;
  mode?: InteractionMode;
}>;

type ProcedureName<Handle extends AnyProjectedInteractionHandle, Options extends ProcedureOptions> =
  Options extends { readonly name: infer Name extends string }
    ? Name
    : Handle["interactionId"] | Extract<Options["name"], string>;

type ProcedureMode<Handle extends AnyProjectedInteractionHandle, Options extends ProcedureOptions> =
  Options extends { readonly mode: infer Mode extends InteractionMode }
    ? Mode
    : Handle["modes"][number] | Extract<Options["mode"], InteractionMode>;

type CompatibleMode<Handle extends AnyProjectedInteractionHandle, Options extends ProcedureOptions> =
  Options extends { readonly mode: infer Mode extends InteractionMode }
    ? [Mode & Handle["modes"][number]] extends [never]
      ? never
      : unknown
    : unknown;

type TrpcRoot<Context extends object> = {
  ctx: Context;
  meta: object;
  errorShape: TRPCDefaultErrorShape;
  transformer: false;
};

type ProcedureFailure = Extract<HandoffResult, { kind: "denied" | "fault" }>;
type ProcedureProposal<Handle> = Handle extends ProjectedInteractionHandle<any, any, infer Preview>
  ? Preview
  : never;

type ProcedureOutcome<Handle extends AnyProjectedInteractionHandle, Mode extends InteractionMode> =
  Mode extends "direct"
    ? Omit<RemoteCallResult, "result" | "mode"> & Readonly<{
        mode: Mode;
        result: ProcedureFailure | Extract<HandoffResult, { kind: "declared-error" }> |
          Readonly<{ kind: "returned"; value: InteractionOutput<Handle> }>;
      }>
    : Omit<RemoteCallResult, "result" | "mode"> & Readonly<{
        mode: Mode;
        result: ProcedureFailure | Readonly<{ kind: "proposed"; proposal: ProcedureProposal<Handle> }>;
      }>;

type ProcedureDefinition<Entry extends TrpcProcedure> = {
  input: Entry["handle"]["inputArity"] extends 0 ? void | null : InteractionInput<Entry["handle"]>;
  output: ProcedureOutcome<Entry["handle"], Entry["mode"]>;
  meta: unknown;
};

type RouterProcedure<Kind extends TrpcProcedureKind, Entry extends TrpcProcedure> =
  Kind extends "query" ? TRPCQueryProcedure<ProcedureDefinition<Entry>>
    : TRPCMutationProcedure<ProcedureDefinition<Entry>>;

type ProcedurePath<Name extends string, Leaf> =
  Name extends `${infer Namespace}.${infer Rest}`
    ? { [Key in Namespace]: ProcedurePath<Rest, Leaf> }
    : { [Key in Name]: Leaf };

type ProcedureBranch<Entry extends TrpcProcedure> = Entry extends unknown
  ? ProcedurePath<Entry["name"], RouterProcedure<Entry["kind"], Entry>>
  : never;

type UnionToIntersection<Value> =
  (Value extends unknown ? (value: Value) => void : never) extends
    (value: infer Intersection) => void ? Intersection : never;

type IsUnion<Value, Whole = Value> = Value extends unknown
  ? [Whole] extends [Value] ? false : true
  : never;

// Dynamic arrays and names (including template patterns and unions) cannot
// promise that every name visible to TypeScript will exist on the router.
type IsStaticName<Name extends string> = Record<never, never> extends Record<Name, never>
  ? false
  : true extends IsUnion<Name> ? false : true;

type ProcedureRecord<Entries extends readonly TrpcProcedure[]> = Entries extends readonly []
  ? Record<never, never>
  : Extract<UnionToIntersection<ProcedureBranch<Entries[number]>>, TRPCRouterRecord>;

type IsStaticProcedure<Entry extends TrpcProcedure> =
  true extends IsUnion<Entry> | IsUnion<Entry["handle"]> ? false : IsStaticName<Entry["name"]>;

type TrpcRouter<Context extends object, Entries extends readonly TrpcProcedure[]> =
  number extends Entries["length"] ? AnyRouter
    : true extends IsUnion<Entries> ? AnyRouter
    : false extends { [Index in keyof Entries]: IsStaticProcedure<Entries[Index]> }[number] ? AnyRouter
    : TRPCBuiltRouter<TrpcRoot<Context>, ProcedureRecord<Entries>>;

const procedureDeclarations = new WeakSet<object>();
const PROCEDURE_NAME = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/u;

export function procedure<
  Handle extends AnyProjectedInteractionHandle,
  const Options extends ProcedureOptions = ProcedureOptions,
>(
  handleValue: Handle,
  options: Options & CompatibleMode<Handle, Options>,
): TrpcProcedure<Handle, ProcedureName<Handle, Options>, Options["kind"], ProcedureMode<Handle, Options>>;
export function procedure(
  handleValue: AnyProjectedInteractionHandle,
  options: ProcedureOptions,
): TrpcProcedure {
  const handle = snapshotProjectedHandle(handleValue, "procedure.handle");
  const mode = modeForHandle(handle, options.mode, "procedure.mode");
  const name = options.name ?? handle.interactionId;
  if (!PROCEDURE_NAME.test(name)) {
    throw new AdapterError("INVALID_DECLARATION", "procedure.name", "procedure name must contain dot-separated identifier segments");
  }
  if (options.kind !== "query" && options.kind !== "mutation") {
    throw new AdapterError("INVALID_DECLARATION", "procedure.kind", "procedure kind must be query or mutation");
  }
  const declaration = Object.freeze({ handle, mode, name, kind: options.kind });
  procedureDeclarations.add(declaration);
  return declaration;
}

type RouterLeaf = Readonly<{ leaf: unknown }>;
interface RouterTree {
  [name: string]: RouterTree | RouterLeaf;
}

function parseProcedureInput(handle: AnyProjectedInteractionHandle, input: unknown): unknown {
  if (handle.inputArity === 0) {
    return input === undefined ? null : input;
  }
  return input;
}

function setLeaf(tree: RouterTree, path: string, leaf: unknown): void {
  const segments = path.split(".");
  let cursor = tree;
  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1;
    const existing = cursor[segment];
    if (last) {
      if (existing !== undefined) {
        throw new AdapterError("DUPLICATE_DECLARATION", `procedures.${path}`, `duplicate or colliding tRPC procedure: ${path}`);
      }
      cursor[segment] = Object.freeze({ leaf });
      return;
    }
    if (existing && "leaf" in existing) {
      throw new AdapterError("DUPLICATE_DECLARATION", `procedures.${path}`, `tRPC procedure collides with namespace: ${path}`);
    }
    cursor = (cursor[segment] ??= {}) as RouterTree;
  }
}

export type CreateTrpcRouterOptions<
  ProjectionContext,
  TrpcContext extends object,
  Procedures extends readonly TrpcProcedure[] = readonly TrpcProcedure[],
> = Readonly<{
  binding: ProjectionBinding<any, ProjectionContext>;
  context(context: TrpcContext): ProjectionContext | Promise<ProjectionContext>;
  procedures: Procedures;
}>;

/** Create a router containing only explicitly declared Binding procedures. */
export async function createTrpcRouter<
  ProjectionContext,
  TrpcContext extends object,
  const Procedures extends readonly TrpcProcedure[] = readonly TrpcProcedure[],
>(options: CreateTrpcRouterOptions<ProjectionContext, TrpcContext, Procedures>): Promise<TrpcRouter<TrpcContext, Procedures>>;
export async function createTrpcRouter<
  ProjectionContext,
  TrpcContext extends object,
>(options: CreateTrpcRouterOptions<ProjectionContext, TrpcContext>): Promise<AnyRouter> {
  if (!options || typeof options.context !== "function") {
    throw new AdapterError("INVALID_DECLARATION", "createTrpcRouter.context", "context must resolve one invocation-scoped host value");
  }
  for (const [index, declaration] of options.procedures.entries()) {
    if (!procedureDeclarations.has(declaration)) {
      throw new AdapterError("INVALID_DECLARATION", `procedures[${index}]`, "procedures must be created by procedure()");
    }
  }
  let exposure: Awaited<ReturnType<typeof compileExposure>>;
  try {
    const handoff = await createCheckedHandoff(options.binding);
    exposure = await compileExposure(handoff, options.procedures.map((entry) => ({
      handle: entry.handle,
      mode: entry.mode,
    })));
  } catch {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createTrpcRouter.procedures",
      "the tRPC router could not compile its declared exposure",
    );
  }
  const t = initTRPC.context<TrpcContext>().create();
  const tree: RouterTree = {};

  for (const declaration of options.procedures) {
    const exposed = exposure.interactions.get(interactionKey(
      declaration.handle.interactionId,
      declaration.mode,
    ));
    if (!exposed) {
      throw new AdapterError(
        "INVALID_DECLARATION",
        `procedures.${declaration.name}`,
        "the tRPC procedure is absent from the compiled exposure",
      );
    }
    const resolver = async (input: unknown, context: TrpcContext): Promise<RemoteCallResult> => {
      let prepared: Awaited<ReturnType<typeof prepareExposedInteraction>>;
      let hostContext: ProjectionContext;
      try {
        hostContext = await options.context(context);
        prepared = await prepareExposedInteraction({
          exposure,
          handle: declaration.handle,
          mode: declaration.mode,
          input,
        });
      } catch {
        return faultResult(exposure, exposed, "realization-failed");
      }
      try {
        return await invokePreparedInteraction(
          exposure,
          prepared.invocation,
          hostContext,
        );
      } catch {
        return sanitizedInternalResult(exposure, prepared.exposed);
      }
    };
    const base = t.procedure.input((input: unknown) =>
      parseProcedureInput(declaration.handle, input) as InteractionInput<typeof declaration.handle>
    );
    const leaf = declaration.kind === "query"
      ? base.query(({ input, ctx }) => resolver(input, ctx as unknown as TrpcContext))
      : base.mutation(({ input, ctx }) => resolver(input, ctx as unknown as TrpcContext));
    setLeaf(tree, declaration.name, leaf);
  }

  const build = (node: RouterTree): ReturnType<typeof t.router> =>
    t.router(Object.fromEntries(Object.entries(node).map(([name, childValue]) => {
      const child = childValue as RouterTree | RouterLeaf;
      return [name, "leaf" in child ? child.leaf : build(child)];
    })) as Parameters<typeof t.router>[0]);
  return build(tree);
}

export type CreateTrpcHandlerOptions<ProjectionContext> = Readonly<{
  binding: ProjectionBinding<any, ProjectionContext>;
  context(request: Request): ProjectionContext | Promise<ProjectionContext>;
  procedures: readonly TrpcProcedure[];
  endpoint?: string;
}>;

export function createTrpcHandler<ProjectionContext>(
  options: CreateTrpcHandlerOptions<ProjectionContext>,
): HttpHandler {
  const endpoint = options.endpoint ?? "/trpc";
  const router = createTrpcRouter({
    binding: options.binding,
    context: (context: { request: Request }) => options.context(context.request),
    procedures: options.procedures,
  });
  return async (request) => {
    let ready: AnyRouter;
    try {
      ready = await router;
    } catch {
      return Response.json({
        certainty: "not-started",
        error: {
          kind: "internal",
          code: "ADAPTER_INITIALIZATION_FAILED",
          message: "The tRPC adapter could not initialize its declared exposure.",
        },
      }, { status: 500 });
    }
    return fetchRequestHandler({
      endpoint,
      req: request,
      router: ready,
      createContext: () => ({ request }),
    });
  };
}

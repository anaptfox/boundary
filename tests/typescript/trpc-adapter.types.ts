import {
  b,
  compileInteractions,
  defineInteraction,
  projectInteractions,
  type InteractionMode,
  type ProjectedInteractionHandle,
  type ProjectionBinding,
} from "@foxworth/boundary";
import {
  createTrpcRouter,
  procedure,
  type TrpcProcedure,
} from "@foxworth/boundary/frameworks/trpc";
import type { AnyRouter, inferRouterInputs, inferRouterOutputs } from "@trpc/server";

const Todo = b.object({ id: b.string(), title: b.string() });
const definitions = {
  list: defineInteraction({ id: "todos.list", output: b.array(Todo) }),
  create: defineInteraction({ id: "todos.create", input: b.object({ title: b.string() }), output: Todo }),
};
const compiled = compileInteractions(definitions);
const projection = projectInteractions(compiled, {
  list: { interaction: compiled.handles.list, modes: ["direct"] },
  create: { interaction: compiled.handles.create, modes: ["direct", "request"] },
});
const requestOnly = projectInteractions(compiled, {
  create: { interaction: compiled.handles.create, modes: ["request"] },
});

type Assert<Condition extends true> = Condition;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type HostContext = Readonly<{ actorId: string }>;

/** Compile-only fixture. The same source is checked against the packed SDK. */
export async function staticTrpcProcedures(binding: ProjectionBinding<typeof projection.handles, HostContext>) {
  type CallerContext = Readonly<{ actor: HostContext }>;
  const callerContext = { actor: { actorId: "editor" } };
  const context = (received: CallerContext) => received.actor;
  const router = await createTrpcRouter({
    binding, context,
    procedures: [
      procedure(projection.handles.list, { kind: "query" }),
      procedure(projection.handles.create, { name: "todos.propose", kind: "mutation", mode: "request" }),
      procedure(projection.handles.create, { name: "tools.write.add", kind: "mutation", mode: "direct" }),
    ],
  });
  const caller = router.createCaller(callerContext);
  const listed = await caller.todos.list();
  await caller.todos.list(null);
  const proposed = await caller.todos.propose({ title: "Sound mix" });
  const added = await caller.tools.write.add({ title: "Opening shot" });

  type ClientInput = inferRouterInputs<typeof router>["todos"]["propose"];
  type ClientResult = inferRouterOutputs<typeof router>["tools"]["write"]["add"]["result"];
  type ReadValue = Extract<typeof listed.result, { kind: "returned" }>["value"];
  type ApprovedValue = Extract<typeof added.result, { kind: "returned" }>["value"];
  type Proof = [
    Assert<Equal<typeof router.todos.list._def.type, "query">>,
    Assert<Equal<typeof router.todos.propose._def.type, "mutation">>,
    Assert<Equal<typeof proposed.mode, "request">>,
    Assert<Equal<typeof added.mode, "direct">>,
    Assert<Equal<typeof proposed.result.kind, "proposed" | "denied" | "fault">>,
    Assert<Equal<ClientInput, Readonly<{ title: string }>>>,
    Assert<Equal<ReadValue, readonly Readonly<{ id: string; title: string }>[]>>,
    Assert<Equal<ApprovedValue, Readonly<{ id: string; title: string }>>>,
    Assert<Equal<Extract<ClientResult, { kind: "returned" }>["value"]["title"], string>>,
  ];

  // @ts-expect-error Procedure input retains its Boundary schema type.
  await caller.todos.propose({ title: 42 });
  // @ts-expect-error Input is required for the propose procedure.
  await caller.todos.propose();
  // @ts-expect-error The list procedure has zero input arity.
  await caller.todos.list({});
  // @ts-expect-error The router exposes only the declared routes and namespaces.
  await caller.todos.remove({ id: "one" });
  // @ts-expect-error tRPC retains the transport's context type.
  router.createCaller({ actor: { actorId: 42 } });

  return undefined as unknown as Proof;
}

export async function dynamicTrpcProcedures(
  binding: ProjectionBinding<typeof projection.handles, HostContext>,
  name: string,
  finiteName: "one" | "two",
  patternedName: `todos.${string}`,
) {
  const context = () => ({ actorId: "editor" });
  const procedures: readonly TrpcProcedure[] = [procedure(projection.handles.list, { kind: "query" })];
  const dynamicArray = await createTrpcRouter({ binding, context, procedures });
  const dynamicName = await createTrpcRouter({ binding, context, procedures: [
    procedure(projection.handles.list, { kind: "query", name }),
  ] });
  const dynamicUnion = await createTrpcRouter({ binding, context, procedures: [
    procedure(projection.handles.list, { kind: "query", name: finiteName }),
  ] });
  const dynamicPattern = await createTrpcRouter({ binding, context, procedures: [
    procedure(projection.handles.list, { kind: "query", name: patternedName }),
  ] });
  const dynamicTuple = await createTrpcRouter({ binding, context, procedures: name
    ? [procedure(projection.handles.list, { kind: "query" })] as const
    : [procedure(projection.handles.list, { kind: "query", name: "alternate" })] as const,
  });
  const dynamicHandle = await createTrpcRouter({ binding, context, procedures: [
    procedure(name ? projection.handles.list : projection.handles.create, { kind: "query", name: "example", mode: "direct" }),
  ] });
  type Proof = [
    Assert<Equal<typeof dynamicArray, AnyRouter>>,
    Assert<Equal<typeof dynamicName, AnyRouter>>,
    Assert<Equal<typeof dynamicUnion, AnyRouter>>,
    Assert<Equal<typeof dynamicPattern, AnyRouter>>,
    Assert<Equal<typeof dynamicTuple, AnyRouter>>,
    Assert<Equal<typeof dynamicHandle, AnyRouter>>,
  ];
  return undefined as unknown as Proof;
}

export function trpcProcedureModes(modeFromConfiguration: InteractionMode) {
  // @ts-expect-error A request-only handle cannot declare a direct procedure.
  procedure(requestOnly.handles.create, { kind: "mutation", mode: "direct" });
  // A runtime-selected mode is still accepted and checked by procedure().
  const dynamic = procedure(requestOnly.handles.create, { kind: "mutation", mode: modeFromConfiguration });
  const inferred = procedure(requestOnly.handles.create, { kind: "mutation" });
  type Proof = [
    Assert<Equal<typeof dynamic.mode, InteractionMode>>,
    Assert<Equal<typeof inferred.mode, "request">>,
  ];
  return undefined as unknown as Proof;
}

export async function typedRequestPreview(
  binding: ProjectionBinding<typeof requestOnly.handles, HostContext>,
  // Generated Boundary references can carry an explicit request preview type.
  handle: ProjectedInteractionHandle<typeof compiled.handles.create, readonly ["request"], Readonly<{ proposalId: string }>>,
) {
  const router = await createTrpcRouter({
    binding,
    context: () => ({ actorId: "editor" }),
    procedures: [procedure(handle, { name: "preview", kind: "mutation" })],
  });
  const outcome = await router.createCaller({}).preview({ title: "Sound mix" });
  type Preview = Extract<typeof outcome.result, { kind: "proposed" }>["proposal"];
  type Proof = Assert<Equal<Preview, Readonly<{ proposalId: string }>>>;
  return undefined as unknown as Proof;
}

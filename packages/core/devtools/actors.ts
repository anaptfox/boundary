import { bindingDescriptions, type BindingInteractionDescription, type JsonSchema } from "@foxworth/boundary/program";
import { withFixture, type Caller, type OpenFixture } from "./fixture";

type Roles = Record<string, Caller>;

/** Each actor already has a context. Its methods accept only the interaction input. */
export type Bound<R extends Roles> = {
  [K in keyof R]: {
    [M in keyof R[K]["direct"]]: R[K]["direct"][M] extends (...args: infer Args) => infer Output
      ? Args extends [...infer Input, ...R[K]["contextArgs"]] ? (...input: Input) => Output : never
      : never;
  }
};

export function runActors<R extends Roles, V>(open: OpenFixture<R>, workflow: (actors: Bound<R>) => Promise<V>) {
  return withFixture(open, () => {}, async ({ subject }) => {
    let active = true;
    const actors = Object.fromEntries(Object.entries(subject).map(([name, caller]) => {
      const actions = caller.binding.manifest.interactions.filter(entry => entry.mode === "direct");
      return [name, Object.fromEntries(actions.map(({ alias, inputArity }) => {
        const fn = Object.getOwnPropertyDescriptor(caller.direct, alias)?.value;
        if (typeof fn !== "function") throw new TypeError("Missing method " + alias);
        return [alias, (...args: unknown[]) => {
          if (!active) throw new Error("Test actor used outside run()");
          if (args.length !== inputArity) throw new TypeError("Wrong argument count for " + alias);
          return Reflect.apply(fn, caller.direct, [...args, ...caller.contextArgs]);
        }];
      }))];
    })) as Bound<R>;
    try {
      return await workflow(actors);
    } finally {
      active = false;
    }
  });
}

export type Action = {
  caller: string;
  alias: string;
  action: string;
  reads: readonly string[];
  changes: readonly string[];
  description?: string;
  input?: JsonSchema | null;
} & (
  | { mode: "direct"; output?: JsonSchema; errors?: JsonSchema }
  | { mode: "request"; request?: BindingInteractionDescription["request"] }
);

export function describeActors<R extends Roles>(open: OpenFixture<R>, action?: string): Promise<Action[]> {
  return withFixture(open, () => {}, async ({ subject }) => {
    const catalog: Action[] = [];
    for (const [caller, role] of Object.entries(subject)) {
      for (const entry of bindingDescriptions(role.binding.manifest)) {
        const { alias, interactionId, mode, inputArity, expected, request } = entry;
        if (action !== undefined && action !== interactionId) continue;
        const { reads, changes, inputSchema, outputSchema, errorSchema } = expected.contract;
        const summary = { caller, alias, action: interactionId, reads, changes };
        if (action === undefined) {
          catalog.push({ ...summary, mode });
          continue;
        }
        const detail = { ...summary, description: expected.docs.description, input: inputArity ? inputSchema : null };
        catalog.push(mode === "request" ? { ...detail, mode, request }
          : { ...detail, mode, output: outputSchema, errors: errorSchema });
      }
    }
    return catalog;
  });
}

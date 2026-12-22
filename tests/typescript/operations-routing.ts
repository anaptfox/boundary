import { b, defineInteraction } from "@foxworth/boundary";
import {
  bindProjection, compileInteractions, direct, directRealizationIds,
  implementInteractions, installInteractions, projectInteractions,
} from "../../packages/core/host/index";

// A single submission. Four reviewers are identified by (desk, seat).
const interactions = {
  inspect: defineInteraction({
    id: "review.inspect", output: b.object({ hint: b.boolean() }),
    reads: ["reviewer"], changes: [],
  }),
  submit: defineInteraction({
    id: "review.submit", input: b.object({ route: b.boolean() }),
    output: b.object({ published: b.boolean() }),
    reads: ["reviewer", "submission"], changes: ["submission"],
  }),
};
const compiled = compileInteractions(interactions);
const projection = projectInteractions(compiled, {
  inspect: direct(compiled.handles.inspect), submit: direct(compiled.handles.submit),
});
type Context = { role: "contributor" };
export async function reviewTrial(signal: "constant" | "seat" | "desk", desk: boolean, seat: boolean, route: boolean) {
  let submitted = false;
  const implementations = implementInteractions<typeof interactions, Context>(interactions, {
    inspect: () => ({ hint: signal === "constant" ? false : signal === "desk" ? desk : seat }),
    submit(input) {
      if (submitted) throw Error("Only one submission");
      submitted = true;
      return { published: input.route === desk };
    },
  });
  const { installation } = installInteractions<typeof interactions, Context>(compiled, {
    installationId: "review:single", implementations,
    realizationIds: directRealizationIds(compiled, signal),
  });
  const bound = bindProjection(projection, installation, {
    admit: ({ context }) => context.role === "contributor"
      ? { decision: "allow" } : { decision: "deny", reason: "Contributor required" },
  });
  if (bound.status !== "bound") throw Error("Expected bound projection");
  const caller = bound.binding.connect();
  const context = { role: "contributor" } as const;
  const { hint } = await caller.call(projection.handles.inspect, context);
  const { published } = await caller.call(projection.handles.submit, { route }, context);
  return { signal, desk, seat, hint, route, published };
}

export async function trials() {
  const bits = [false, true];
  const rows = [];
  for (const signal of ["constant", "seat", "desk"] as const)
    for (const desk of bits) for (const seat of bits) for (const route of bits)
      rows.push(await reviewTrial(signal, desk, seat, route));
  return rows;
}

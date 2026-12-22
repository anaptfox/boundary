import { b, defineInteraction } from "@foxworth/boundary";
import {
  bindProjection, compileInteractions, direct, directRealizationIds,
  implementInteractions, installInteractions, projectInteractions,
} from "../../packages/core/host/index";

const interactions = {
  submit: defineInteraction({
    id: "review.submitForRouting",
    output: b.object({ published: b.boolean(), tag: b.boolean() }),
    reads: ["reviewer"], changes: ["submission"],
  }),
};
const compiled = compileInteractions(interactions);
const projection = projectInteractions(compiled, { submit: direct(compiled.handles.submit) });
type Actor = { role: "contributor" };

async function submit(receipt: "constant" | "desk" | "parity", desk: boolean, seat: boolean) {
  const submissions: boolean[] = [];
  const implementations = implementInteractions<typeof interactions, Actor>(interactions, {
    submit() {
      const route = desk;
      submissions.push(route);
      return {
        published: route === desk,
        tag: receipt === "constant" ? false : receipt === "desk" ? route : route !== seat,
      };
    },
  });
  const { installation } = installInteractions<typeof interactions, Actor>(compiled, {
    installationId: "review:delegated", implementations,
    realizationIds: directRealizationIds(compiled, receipt),
  });
  const bound = bindProjection(projection, installation, {
    admit: ({ context }) => context.role === "contributor"
      ? { decision: "allow" } : { decision: "deny", reason: "Contributor required" },
  });
  if (bound.status !== "bound") throw Error("Expected bound projection");
  const reply = await bound.binding.connect().call(projection.handles.submit, { role: "contributor" });
  // Only reply crosses the caller boundary. The rest is test evidence.
  return { receipt, desk, seat, submissions, reply };
}

export async function delegationTrials() {
  const rows = [];
  for (const receipt of ["constant", "desk", "parity"] as const)
    for (const desk of [false, true]) for (const seat of [false, true])
      rows.push(await submit(receipt, desk, seat));
  return rows;
}

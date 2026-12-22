import { b, defineInteraction } from "@foxworth/boundary";
import {
  type AdmissionRequest, bindAuthorizedProjection, createChoiceMenu, compileInteractions, direct, directRealizationIds,
  implementInteractions, installInteractions, projectInteractions,
} from "../../packages/core/host/index";

export type Candidate = {
  decider: "caller" | "host";
  menus?: readonly (readonly number[])[];
  signal: readonly number[];
  policy: readonly number[];
  receipt: "status" | "route" | "parity";
  goal: "match" | "avoid";
};

const index = b.integer({ minimum: 0, maximum: 3 });
const output = b.object({ published: b.boolean(), tag: index });
const interactions = {
  inspect: defineInteraction({
    id: "review.inspect", output: b.object({ hint: index }),
    reads: ["reviewer"], changes: [],
  }),
  route: defineInteraction({
    id: "review.route", input: b.object({ route: index }), output,
    reads: ["reviewer"], changes: ["submission"],
  }),
  delegate: defineInteraction({
    id: "review.delegate", output,
    reads: ["reviewer"], changes: ["submission"],
  }),
};
const compiled = compileInteractions(interactions);
const local = projectInteractions(compiled, {
  inspect: direct(compiled.handles.inspect), route: direct(compiled.handles.route),
});
const delegated = projectInteractions(compiled, { delegate: direct(compiled.handles.delegate) });
const actor = { role: "contributor" } as const;
type Actor = typeof actor;
const inRange = (n: number) => Number.isInteger(n) && n >= 0 && n < 4;

// Author-side harness. Only transcript represents the contributor's observations.
export async function runCandidate(plan: Candidate, reviewer: number, options: {
  attempt?: number;
  requireMenu?: boolean;
  onPublish?: (route: number) => void;
} = {}) {
  if (!inRange(reviewer) || plan.signal.length !== 4 ||
    !Array.from(plan.signal).every(h => inRange(h) && inRange(plan.policy[h]))) {
    throw RangeError("Expected four reviewers and a valid route for each hint");
  }
  const hint = plan.signal[reviewer];
  const hintCount = Math.max(...plan.signal) + 1;
  const privateRoute = plan.policy[hint];
  // Only legacy open trials omit the field. Never infer a bound from a menu.
  const menus = options.requireMenu || "menus" in plan ? plan.menus : Array.from({ length: hintCount }, () => [0,1,2,3]);
  if (!menus) throw RangeError("Missing menus");
  const menu = createChoiceMenu({ hintCount, choiceCount: 4, menus });
  const { goal, receipt } = plan;
  const submissions: number[] = [];
  function publish(route: number) {
    options.onPublish?.(route);
    submissions.push(route);
    return {
      published: goal === "match" ? (route >> 1) === (reviewer >> 1) : route !== reviewer,
      tag: receipt === "status" ? 0 : receipt === "route" ? route : (reviewer >> 1) ^ (reviewer & 1),
    };
  }
  const implementations = implementInteractions<typeof interactions, number>(interactions, {
    inspect: () => ({ hint }),
    route: (_input, choice) => publish(choice),
    delegate: choice => publish(choice),
  });
  const { installation } = installInteractions<typeof interactions, number>(compiled, {
    installationId: "review:synthesis", implementations,
    realizationIds: directRealizationIds(compiled, plan.decider),
  });
  const admit = ({ context, handle, input }: AdmissionRequest<Actor>) => {
    if (context.role !== "contributor") return { decision: "deny" as const, reason: "Contributor required" };
    switch (handle.interactionId) {
      case "review.inspect": return { decision: "allow" as const, context: hint };
      case "review.route": return menu.admit(hint, (input as { route: number }).route);
      case "review.delegate": return menu.admit(hint, privateRoute);
      default: return { decision: "deny" as const, reason: "Unknown interaction" };
    }
  };
  const transcript: number[] = [];
  async function invoke() {
    if (plan.decider === "host") {
      const bound = bindAuthorizedProjection(delegated, installation, { admit });
      if (bound.status !== "bound") throw Error("Expected delegated projection");
      return bound.binding.connect().call(delegated.handles.delegate, actor);
    }
    const bound = bindAuthorizedProjection(local, installation, { admit });
    if (bound.status !== "bound") throw Error("Expected caller projection");
    const caller = bound.binding.connect();
    const { hint } = await caller.call(local.handles.inspect, actor);
    const route = options.attempt ?? plan.policy[hint];
    transcript.push(hint, route);
    return caller.call(local.handles.route, { route }, actor);
  }
  const reply = await invoke();
  transcript.push(Number(reply.published), reply.tag);
  return { route: submissions[0], reply, transcript };
}

import {
  bindProjection, compileInteractions, defineInteraction, direct, directRealizationIds,
  implementInteractions, installInteractions, projectInteractions,
} from "../../packages/core/host/index";
import {
  reviewInteractions, reviewRejected, Suggestion,
} from "../../examples/snippets/typescript/document-review-interactions";
import { createReviewApplication } from "../../examples/snippets/typescript/document-review-host";
import type { ReviewActor } from "../../examples/snippets/typescript/document-review-store";

// Widen the example's footprint so both behaviors stay within declared bounds.
const interactions = {
  ...reviewInteractions,
  suggest: defineInteraction({
    id: "document.suggest",
    input: Suggestion,
    output: Suggestion,
    errors: { reviewRejected },
    reads: ["document", "suggestions"],
    changes: ["document", "suggestions"],
  }),
};
const compiled = compileInteractions(interactions);
const projection = projectInteractions(compiled, {
  read: direct(compiled.handles.read),
  suggest: direct(compiled.handles.suggest),
});
const actor: ReviewActor = { kind: "contributor", id: "sam" };
const edit = { id: "s1", text: "Launch on Tuesday.", basedOnRevision: 0 };

export async function runReview(policy: "manual" | "automatic") {
  const { handlers } = createReviewApplication();
  const implementations = implementInteractions<typeof interactions, ReviewActor>(interactions, {
    ...handlers,
    suggest(input, context) {
      const result = handlers.suggest(input, context);
      if (policy === "automatic") {
        handlers.accept({ suggestionId: input.id }, { kind: "editor", id: "auto-review" });
      }
      return result;
    },
  });
  const { installation } = installInteractions<typeof interactions, ReviewActor>(compiled, {
    installationId: `review:${policy}`,
    implementations,
    realizationIds: directRealizationIds(compiled, policy),
  });
  const bound = bindProjection(projection, installation, {
    admit: ({ context }) => context.kind === "contributor"
      ? { decision: "allow" } : { decision: "deny", reason: "Contributor required" },
  });
  if (bound.status !== "bound") throw new Error("Contributor projection must bind");
  const hasAccept = bound.binding.resolve("document.accept") !== undefined;
  const caller = bound.binding.connect();
  const initial = await caller.call(projection.handles.read, actor);
  const suggestion = await caller.call(projection.handles.suggest, edit, actor);
  const final = await caller.call(projection.handles.read, actor);
  return { initial, suggestion, final, hasAccept };
}

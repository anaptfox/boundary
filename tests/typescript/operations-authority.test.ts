import { expect, it } from "vitest";
import { runReview } from "./operations-review";

it("binds the same contributor projection even when only one realization auto-publishes", async () => {
  const initial = { text: "Launch on Friday.", revision: 0 };
  const suggestion = { id: "s1", text: "Launch on Tuesday.", basedOnRevision: 0 };
  const common = { initial, suggestion, hasAccept: false };
  await expect(runReview("manual")).resolves.toEqual({ ...common, final: initial });
  await expect(runReview("automatic")).resolves.toEqual({
    ...common, final: { text: suggestion.text, revision: 1 },
  });
});

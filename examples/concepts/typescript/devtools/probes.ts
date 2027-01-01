import { testApp } from "@foxworth/boundary/devtools";
import { todos, folio } from "../agent-dx/apps";
import { current as todo, lostWrite, todoFixture } from "../../../apps/typescript/todo-multisurface/devtools";
import { consistentLie as noOp, firstOnly } from "../../../apps/typescript/todo-multisurface/lying-store";
import { createTodoStore } from "../../../apps/typescript/todo-multisurface/store";
import { runTodoHost } from "../../../apps/typescript/todo-multisurface/run";
import { current as documents, staleBody, folioFixture } from "../../../apps/typescript/document-workspace/dev/fixture";
import { consistentLie as ignoredEdit, swapped } from "../../../apps/typescript/document-workspace/dev/lying-store";
import { edit } from "../../../apps/typescript/document-workspace/dev/behaviors";

// Additional controls. The default sample hits the last row and fits in 12 characters.
const lastOnly = todoFixture("last-only", () => {
  const store = createTodoStore();
  return { ...store, complete: () => store.complete(store.list().at(-1)!.id) };
});
const truncated = folioFixture({
  id: "folio:save:truncated",
  wrap: store => ({ ...store, saveDocument: input => store.saveDocument({ ...input, body: input.body.slice(0, 12) }) }),
});

export const probes = {
  todo: async () => {
    const reports = [];
    for (const [store, candidate] of Object.entries({ current: todo, lostWrite, noOp, firstOnly, lastOnly })) {
      const observations = await testApp(candidate, runTodoHost).probe();
      const comparisons = await todos.compare(candidate);
      reports.push({ store, observations, comparisons });
    }
    return reports;
  },
  folio: async () => {
    const reports = [];
    for (const [store, candidate] of Object.entries({ current: documents, staleBody, ignoredEdit, swapped, truncated })) {
      const observations = await testApp(candidate, edit).probe();
      const comparisons = await folio.compare(candidate);
      reports.push({ store, observations, comparisons });
    }
    return reports;
  },
};

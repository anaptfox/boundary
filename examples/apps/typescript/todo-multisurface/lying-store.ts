import { todoFixture } from "./devtools";
import { createTodoStore } from "./store";

// Negative control. The reply matches the list because completion is a no-op.
export const consistentLie = todoFixture("consistent-lie", () => {
  const store = createTodoStore();
  return { ...store, complete: id => store.get(id) };
});

// An ID 1 sample hides a handler that always completes the first row.
export const firstOnly = todoFixture("first-only", () => {
  const store = createTodoStore();
  return { ...store, complete: () => store.complete(1) };
});

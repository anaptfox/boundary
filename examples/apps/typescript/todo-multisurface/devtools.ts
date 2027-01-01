import { verifyDirectBinding } from "@foxworth/boundary/testing";
import { check, compare, observe, type OpenFixture } from "@foxworth/boundary/devtools";
import { completion } from "./completion.behavior";
import type { TodoHost } from "./host";
import { interactions } from "./interactions";
import { runTodoHost } from "./run";
import { createTodoStore } from "./store";
import { current, todoFixture } from "./fixture";
export { current, todoFixture };

// A deliberately faulty replacement. Only the development entry imports it.
export const lostWrite = todoFixture("lost-write", () => {
  const store = createTodoStore();
  return {
    ...store,
    complete(id) {
      const todo = store.get(id);
      return todo && { ...todo, completed: true };
    },
  };
});

export function discover(open = current) {
  return observe(open, runTodoHost);
}

export function verify(open = current) {
  return check(open, completion);
}

// The screen offers every Todo interaction. Isolate each one so that clearing
// the list cannot turn completion and reopen into missing-item probes.
async function probe(open: OpenFixture<TodoHost>) {
  const outcomes = await Promise.all(Object.keys(interactions).map(async alias => {
    const fixture = await open(() => {});
    try {
      const { screenBinding, screenContext } = fixture.subject;
      const { ok, validCasesRun, invalidCasesRun, returned, denied, declaredErrors } =
        await verifyDirectBinding(screenBinding, screenContext, { aliases: [alias] });
      return { alias, ok, validCasesRun, invalidCasesRun, returned, denied, declaredErrors };
    } finally {
      await fixture.dispose?.();
    }
  }));
  const sum = (key: "validCasesRun" | "invalidCasesRun" | "returned" | "denied" | "declaredErrors") =>
    outcomes.reduce((total, report) => total + report[key], 0);
  return {
    ok: outcomes.length > 0 && outcomes.every(report => report.ok && report.returned > 0),
    checkedInteractions: outcomes.length, validCasesRun: sum("validCasesRun"), invalidCasesRun: sum("invalidCasesRun"),
    returned: sum("returned"), denied: sum("denied"), declaredErrors: sum("declaredErrors"), outcomes,
  };
}

export async function demo() {
  const flow = await discover(lostWrite);
  const generated = { current: await probe(current), candidate: await probe(lostWrite) };
  const comparison = await compare(current, lostWrite, completion);
  return { flow, generated, comparison };
}

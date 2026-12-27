import type { Todo } from "./interactions";
import { readbacks } from "./readbacks.generated";

const complete = {
  completedAsRequested: ({ input, seen }: { input: { id: number }; seen: Todo | undefined }) =>
    seen?.id === input.id && seen.completed,
};

export const rules = [
  readbacks["agent.complete.screen.list"].expect(complete),
  readbacks["screen.complete.agent.list"].expect(complete),
  readbacks["screen.clear.agent.list"].expect({
    removedBoth: ({ reply }) => reply.removed === 2,
    empty: ({ seen }) => seen.length === 0,
  }),
  readbacks["screen.reopen.agent.list"].expect({
    reopened: ({ input, seen }) => seen?.id === input.id && !seen.completed,
  }, async ({ screen, agent }, target) => {
    await screen.direct.complete({ id: target.id }, ...screen.contextArgs);
    const rows = await agent.direct.list(...agent.contextArgs);
    if (!rows.some(row => row.id === target.id && row.completed)) throw new Error("Reopen requires a completed item");
  }),
];

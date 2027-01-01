import type { Behavior } from "@foxworth/boundary/devtools";
import type { TodoHost } from "./host";

// The application owns the expected result. Review this separately from store changes.
export const completion: Behavior<TodoHost> = {
  id: "agent-completion-visible-on-screen/v1",
  expected: { sameItem: true, acknowledged: true, visible: true },
  async run({ screenCaller, agentCaller, screenContext, agentContext }) {
    const todo = await screenCaller.direct.create({ title: "Readback probe" }, screenContext);
    const reply = await agentCaller.direct.complete({ id: todo.id }, agentContext);
    const rows = await screenCaller.direct.list(screenContext);
    const saved = rows.find(row => row.id === todo.id);
    return {
      sameItem: reply.id === todo.id,
      acknowledged: reply.completed,
      visible: saved?.completed ?? null,
    };
  },
};

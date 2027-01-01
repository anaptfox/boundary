import { defineFixture } from "@foxworth/boundary/devtools";
import { createTodoHost } from "./host";
import { createTodoStore, type TodoStore } from "./store";

export function todoFixture(version: string, createStore: () => TodoStore) {
  return defineFixture(async ({ tap, caller }) => {
    const host = await createTodoHost(createStore(), { version, tap });
    return {
      subject: host,
      callers: {
        screen: caller(host.screenBinding, host.screenContext),
        agent: caller(host.agentBinding, host.agentContext),
      },
    };
  });
}

export const current = todoFixture("v1", createTodoStore);

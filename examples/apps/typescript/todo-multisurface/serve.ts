import { createProtocolHandler, mountHandlers } from "@foxworth/boundary/http";
import { createTodoHost } from "./host";

export async function createTodoServing() {
  const host = await createTodoHost();
  const doors = [
    { path: "/_boundary/screen", binding: host.screenBinding, context: () => host.screenContext },
    { path: "/_boundary/agent", binding: host.agentBinding, context: () => host.agentContext },
  ];
  return {
    host,
    ...mountHandlers(doors.map((door) => ({
      path: door.path,
      fetch: createProtocolHandler(door),
    }))),
  };
}

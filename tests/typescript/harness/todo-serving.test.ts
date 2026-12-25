import { loopback } from "./helpers/loopback";
import { createProjectionClient } from "@foxworth/boundary/client";
import { fetchTransport } from "@foxworth/boundary/http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { createTodoServing } from "../../../examples/harness/todo-multisurface/serve";

it("shares Todo state across both protocol doors and the restricted MCP projection", async () => {
  const serving = await createTodoServing();
  const origin = await loopback(serving.handler);
  const protocol = (door: string) => createProjectionClient(fetchTransport({
    baseUrl: `${origin}/_boundary/${door}`,
  }));
  const screen = protocol("screen");
  const agent = protocol("agent");
  const client = new Client({ name: "todo-client", version: "1.0.0" }, {
    versionNegotiation: { mode: "auto" },
  });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)));
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([
      "todos.complete", "todos.list", "todos.reopen",
    ]);
    const todo = await screen.call(serving.host.screen.handles.create, { title: "Ship Harness" });
    const listed = await client.callTool({ name: "todos.list", arguments: {} });
    expect(listed.structuredContent).toMatchObject({
      result: { kind: "returned", value: expect.arrayContaining([todo]) },
    });
    const completed = await client.callTool({ name: "todos.complete", arguments: { id: todo.id } });
    expect(completed.structuredContent).toMatchObject({
      result: { kind: "returned", value: { ...todo, completed: true } },
    });
    expect(await screen.call(serving.host.screen.handles.list)).toContainEqual({ ...todo, completed: true });
    expect(await agent.call(serving.host.agent.handles.reopen, { id: todo.id })).toEqual(todo);
    expect(await screen.call(serving.host.screen.handles.list)).toContainEqual(todo);
  } finally {
    await client.close();
    await serving.dispose();
  }
});

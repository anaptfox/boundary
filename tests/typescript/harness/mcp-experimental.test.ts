import { expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { projectInteractions } from "@foxworth/boundary";
import { createExperimentalMcpHandler, tool } from "@foxworth/boundary/harness/mcp";
import { createAdapterFixture } from "./helpers/adapter";

async function setup(backgroundReads = ["list"]) {
  const fixture = await createAdapterFixture();
  const projection = projectInteractions(fixture.compiled, {
    list: { interaction: fixture.compiled.handles.list, modes: ["direct"] },
    create: { interaction: fixture.compiled.handles.create, modes: ["direct", "request"] },
  });
  return createExperimentalMcpHandler({
    name: "private", version: "1", binding: await fixture.bind(projection),
    context: () => ({ role: "owner" as const }),
    authorize: request => request.headers.get("authorization") === "Bearer owner",
    tools: [
      tool(projection.handles.list, { name: "list" }),
      tool(projection.handles.create, { mode: "request", name: "propose" }),
      tool(projection.handles.create, { mode: "direct", name: "write" }),
    ],
    backgroundReads,
  });
}

it("runs reads as tasks and signals Control proposals without exposing their contents", async () => {
  const handler = await setup();
  const tasks = new TasksClientExtension();
  const events = new EventsClientExtension();
  const client = new Client({ name: "test", version: "1" }, {
    versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [tasks, events],
  });
  const url = new URL("http://localhost/mcp");
  try {
    await client.connect(new StreamableHTTPClientTransport(url, {
      fetch: (input, init) => {
        const request = new Request(input, init);
        request.headers.set("authorization", "Bearer owner");
        return handler.fetch(request);
      },
    }));
    const sub = await events.subscribe({ name: "boundary.control.changed" });
    try {
      const result = await client.callTool({ name: "propose", arguments: { title: "private" } });
      expect(result.structuredContent).toMatchObject({ result: { kind: "proposed" }, certainty: "not-started" });
      expect((await sub[Symbol.asyncIterator]().next()).value.data).toEqual({});
    } finally {
      await sub.cancel();
    }
    const call = await tasks.callTool({ name: "list", arguments: {} });
    if (call.kind !== "task") throw new Error("expected task");
    const done = await tasks.waitFor(call.task.taskId);
    expect(done).toMatchObject({ result: { structuredContent: { result: { kind: "returned", value: [] } } } });
    expect((await handler.fetch(new Request(url))).status).toBe(403);
  } finally {
    await client.close();
    await handler.close();
  }
  expect((await handler.fetch(new Request(url))).status).toBe(410);
});

it.each(["write", "propose", "unknown"])("rejects background tool %s", async name => {
  await expect(setup([name])).rejects.toMatchObject({ code: "INVALID_DECLARATION" });
});

it("requires task support before dispatching a background read", async () => {
  const handler = await setup();
  const client = new Client({ name: "ordinary", version: "1" }, {
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      fetch: (input, init) => {
        const request = new Request(input, init);
        request.headers.set("authorization", "Bearer owner");
        return handler.fetch(request);
      },
    }));
    await expect(client.callTool({ name: "list", arguments: {} })).rejects.toThrow(/task/i);
  } finally {
    await client.close();
    await handler.close();
  }
});

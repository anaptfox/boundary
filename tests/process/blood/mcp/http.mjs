import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";

const server = spawn(process.argv[2], ["http"], {
  stdio: ["ignore", "pipe", "inherit"], timeout: 40_000, killSignal: "SIGKILL",
});
const closed = once(server, "close");
const lines = createInterface({ input: server.stdout });
const pin = { versionNegotiation: { mode: { pin: "2026-07-28" } } };

try {
  const port = Number((await lines[Symbol.asyncIterator]().next()).value);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  // Outlive the original fixed-length fixture and remain available for MCP.
  for (let i = 0; i < 257; i++) assert.equal((await fetch(url)).status, 403);

  const tasks = new TasksClientExtension();
  const events = new EventsClientExtension({ pollIntervalFloorMs: 50 });
  const client = new Client({ name: "blood-http", version: "1" }, { ...pin, extensions: [tasks, events] });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: "Bearer agent" } },
    }));
    assert.equal(client.getServerVersion()?.name, "boundary-deploy");
    const preview = await client.callTool({ name: "preview", arguments: { version: "v2" } });
    assert.equal(preview.structuredContent.result.kind, "proposed");

    const sub = await events.subscribe({ name: "boundary.control.changed", delivery: "poll" });
    try {
      const again = await client.callTool({ name: "preview", arguments: { version: "v3" } });
      assert.equal(again.structuredContent.result.kind, "proposed");
      const event = await Promise.race([
        sub[Symbol.asyncIterator]().next(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("event timeout")), 4000)),
      ]);
      assert.deepEqual(event.value.data, {});
    } finally {
      await sub.cancel();
    }

    const started = await tasks.callTool({ name: "live", arguments: {} });
    if (started.kind !== "task") throw new Error("expected task");
    assert.match(started.task.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(started.task.createdAt.startsWith("1970-01-01"), false);
    const done = await tasks.waitFor(started.task.taskId, { pollIntervalMs: 50 });
    assert.equal(done.status, "completed");
    assert.deepEqual(done.result.structuredContent.result, { kind: "returned", value: "v1" });

    const pending = await tasks.callTool({ name: "live", arguments: {} });
    if (pending.kind !== "task") throw new Error("expected task");
    await tasks.cancel(pending.task.taskId);
    assert.equal((await tasks.get(pending.task.taskId)).status, "cancelled");
  } finally {
    await client.close();
  }
  server.kill("SIGTERM");
  assert.deepEqual(await closed, [0, null]);
  console.log("Blood MCP HTTP verified auth refusal, tasks, cancellation, event subscriptions and shutdown.");
} finally {
  lines.close();
  if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
  await closed;
}

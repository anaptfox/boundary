import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";

const command = process.argv[2];
const pin = { versionNegotiation: { mode: { pin: "2026-07-28" } } };

{
  const client = new Client({ name: "ordinary", version: "1" }, pin);
  try {
    await client.connect(new StdioClientTransport({ command, args: ["experimental"], stderr: "inherit" }));
    await assert.rejects(client.callTool({ name: "live", arguments: {} }), /task/i);
    const preview = await client.callTool({ name: "preview", arguments: { version: "v2" } });
    assert.equal(preview.structuredContent.result.kind, "proposed");
  } finally {
    await client.close();
  }
}

const tasks = new TasksClientExtension();
const events = new EventsClientExtension({ pollIntervalFloorMs: 50 });
const client = new Client({ name: "blood-experimental", version: "1" }, { ...pin, extensions: [tasks, events] });
try {
  await client.connect(new StdioClientTransport({ command, args: ["experimental"], stderr: "inherit" }));
  const sub = await events.subscribe({ name: "boundary.control.changed", delivery: "poll" });
  try {
    const preview = await client.callTool({ name: "preview", arguments: { version: "v2" } });
    assert.equal(preview.structuredContent.result.kind, "proposed");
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
console.log("Blood MCP experimental stdio verified tasks, cancellation, events and task-required reads.");

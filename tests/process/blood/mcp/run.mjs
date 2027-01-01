import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

// Mirror tests/process/rust-mcp-modern.mjs and tests/typescript/harness/mcp.test.ts.
// The production SDK client drives an actual installed Blood release service.
const command = process.argv[2];
const client = new Client({ name: "blood-consumer", version: "1" }, { versionNegotiation: { mode: "auto" } });
try {
  await client.connect(new StdioClientTransport({ command, args: [], stderr: "inherit" }));
  assert.equal(client.getServerVersion()?.name, "boundary-deploy");
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ["live", "preview", "promote"]);
  assert.deepEqual(tools[0].inputSchema, { type: "object", properties: {}, additionalProperties: false });
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools[1].annotations.readOnlyHint, false);
  assert.equal(tools[1].description, "Propose a release");
  assert.equal(tools[1].inputSchema.properties.version.type, "string");
  assert.deepEqual(tools[1].inputSchema.required, ["version"]);
  const preview = await client.callTool({ name: "preview", arguments: { version: "v2" } });
  assert.ok(!preview.isError);
  assert.deepEqual(JSON.parse(preview.content[0].text), preview.structuredContent);
  assert.equal(preview.structuredContent.mode, "request");
  assert.equal(preview.structuredContent.certainty, "not-started");
  assert.deepEqual(preview.structuredContent.result, { kind: "proposed", proposal: { version: "v2" } });
  const denied = await client.callTool({ name: "promote", arguments: { version: "v2" } });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.bindingDigest, preview.structuredContent.bindingDigest);
  assert.equal(denied.structuredContent.mode, "direct");
  assert.deepEqual(denied.structuredContent.result, { kind: "denied", code: "CALL_NOT_ADMITTED" });
  const live = await client.callTool({ name: "live", arguments: {} });
  assert.equal(live.structuredContent.certainty, "completed");
  assert.deepEqual(live.structuredContent.result, { kind: "returned", value: "v1" });
} finally {
  await client.close();
}

const version = "2026-07-28";
const _meta = {
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const call = (id, name, args) => rpc(id, "tools/call", { _meta, name, arguments: args });
const frames = [
  "{",
  rpc(1, "initialize", { protocolVersion: "2025-11-25" }),
  rpc(2, "tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": version } }),
  call(3, "admin", {}),
  call(4, "live", { injected: true }),
  call(5, "promote", { version: "v2", owner: true }),
  call(6, "preview", null),
  call(7, "preview", { version: "v2" }).replace('"version":"v2"', '"version":"v2","version":"v1"'),
  rpc(8, "tools/call", { _meta, name: "promote", arguments: { version: "v2" }, mode: "request" }),
  call(undefined, "promote", { version: "v2" }),
  rpc("last", "ping", { _meta }),
];
const replies = execFileSync(command, [], { input: frames.join("\n") + "\n", encoding: "utf8", timeout: 5000 })
  .trim().split("\n").map(line => JSON.parse(line));
assert.deepEqual(replies.map(r => r.id), [null, 1, 2, 3, 4, 5, 6, null, 8, "last"]);
assert.deepEqual(replies.slice(0, -1).map(r => r.error.code),
  [-32700, -32022, -32602, -32602, -32602, -32602, -32602, -32700, -32602]);
assert.deepEqual(replies[1].error.data.supported, [version]);
assert.equal(replies.at(-1).result.resultType, "complete");
console.log("Modern MCP stdio verified Blood discovery, direct read, proposal, denial and malformed frame refusal.");

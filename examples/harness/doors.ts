// Run with node --import tsx after building the workspace peers and Harness. Each adapter uses the same public binding.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { createGrantRegistry, createHarnessClient, createHarnessServer, grantAccess } from "@foxworth/boundary/harness";
import { runHarnessCli, startLocalDaemon } from "@foxworth/boundary/harness/node";
import { connectElectronMessagePortFetch, installElectronMessagePortBridge } from "@foxworth/boundary/harness/electron";
import { createHarnessMcpHandler } from "@foxworth/boundary/harness/mcp";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

type Context = { via: "embedded" | "daemon" | "electron" | "mcp" };
const status = defineInteraction({
  id: "demo.status", output: b.object({ via: b.string() }), reads: [], changes: [],
});
const host = createHost({ status }, {
  installationId: "installation:doors", realizationVersion: "1",
  handlers: { status: (context: Context) => ({ via: context.via }) },
  callers: { reader: { direct: ["status"], admit: () => true } },
});
const binding = host.bindings.reader;
const grants = createGrantRegistry({ manifest: binding.manifest });
const { grant } = await grants.createGrant({
  label: "reader", interactions: ["demo.status"], modes: ["direct"],
  scope: { locations: ["/demo"] },
});
const app = "doors";
const credentials = { token: grant.token, location: "/demo" };
function mount(via: Context["via"]) {
  return createHarnessServer({
    app, version: "1.0.0", binding,
    access: grantAccess(grants),
    // The host chooses the channel. No request data can attest human confirmation.
    context: () => ({ via }),
    discovery: { names: { "demo.status": "status" } },
  });
}

async function check(client: ReturnType<typeof createHarnessClient>, via: Context["via"]) {
  const result = await client.invoke("status", {});
  assert(result.ok);
  assert.deepEqual(result.value, { via });
}

const server = mount("embedded");
await check(server.createClient(credentials), "embedded");
const outside = server.createClient({ ...credentials, location: "/another" });
assert.partialDeepStrictEqual(await outside.invoke("status", {}), {
  ok: false, delivery: "not_started", error: { code: "GRANT_LOCATION_DENIED" },
});

const stateDir = await mkdtemp(join(tmpdir(), "doors-"));
try {
  const daemon = await startLocalDaemon({ server: mount("daemon"), stateDir, transport: "tcp" });
  assert.equal(daemon.status, "started");
  try {
    const client = createHarnessClient({ app, fetch: daemon.fetch, baseUrl: daemon.baseUrl, ...credentials });
    await check(client, "daemon");
    const cli = await runHarnessCli(["status"], { client });
    assert.equal(cli.exitCode, 0);
    assert.partialDeepStrictEqual(cli.envelope, { delivery: "committed", value: { via: "daemon" } });
  } finally {
    await daemon.close();
  }
} finally {
  await rm(stateDir, { recursive: true, force: true });
}

// Simulate IPC delivery in Node. In Electron pin the actual window's webContents and mainFrame.
const ipc = new EventEmitter();
const frame = { url: "app://demo", parent: null, isDestroyed: () => false };
const sender = { mainFrame: frame, isDestroyed: () => false };
const bridge = installElectronMessagePortBridge(ipc, mount("electron").fetch, app, {
  validateSender: event => Object.is(event.sender, sender) &&
    Object.is(event.senderFrame, frame) && event.senderFrame?.url === "app://demo",
});
try {
  const renderer = connectElectronMessagePortFetch((channel, _message, ports) => {
    ipc.emit(channel, { sender, senderFrame: frame, ports });
  }, { channel: app });
  try {
    await check(createHarnessClient({ app, fetch: renderer.fetch, ...credentials }), "electron");
  } finally {
    renderer.dispose();
  }
} finally {
  bridge.dispose();
}

// One handler serves every caller. Each request's credentials decide its tools.
const mcp = mount("mcp");
const handler = createHarnessMcpHandler({ name: app, version: "1.0.0", server: mcp });
const agent = new Client({ name: "example", version: "1" }, { versionNegotiation: { mode: "auto" } });
try {
  await agent.connect(new StreamableHTTPClientTransport(new URL("http://doors.local/mcp"), {
    requestInit: { headers: { authorization: `Bearer ${grant.token}`, [mcp.locationHeader]: credentials.location } },
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  }));
  assert.deepEqual((await agent.listTools()).tools.map(tool => tool.name), ["status"]);
  const reply = await agent.callTool({ name: "status", arguments: {} });
  assert.partialDeepStrictEqual(reply.structuredContent, { value: { via: "mcp" } });
} finally {
  await agent.close();
  await handler.close();
  grants.revokeGrant(grant.grantId);
}
console.log("Embedded, TCP, CLI, simulated Electron IPC and MCP passed");

// Run after building Harness. An optional argument points to the ESM entry file of an isolated Pi install.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { createHarnessServer, trustedLocalAccess } from "../../dist/index.js";
import { piTools } from "./tools.ts";

const pi = await import(process.argv[2] ? pathToFileURL(resolve(process.argv[2])).href : "@earendil-works/pi-coding-agent");
const ping = defineInteraction({
  id: "demo.ping", summary: "Echo a string", input: b.object({ text: b.string() }),
  output: b.object({ text: b.string() }), reads: [], changes: [],
});
const host = createHost({ ping }, {
  installationId: "installation:pi:demo", realizationVersion: "1",
  handlers: { ping: input => input }, callers: { demo: { direct: ["ping"], admit: () => true } },
});
const server = createHarnessServer({
  app: "demo", version: "1", binding: host.bindings.demo,
  access: trustedLocalAccess("demo"), context: () => undefined,
});
const tools = piTools(server.discovery, server.createClient({ expectedBindingDigest: server.discovery.bindingDigest }));
const cwd = await mkdtemp(join(tmpdir(), "harness-pi-"));
let session;
try {
  const settingsManager = pi.SettingsManager.inMemory();
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
    noThemes: true, noPromptTemplates: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(cwd, "auth.json"), modelsPath: null, allowModelNetwork: false,
  });
  ({ session } = await pi.createAgentSession({
    cwd, agentDir: cwd, sessionManager: pi.SessionManager.inMemory(cwd),
    settingsManager, modelRuntime, resourceLoader, noTools: "builtin", customTools: tools.customTools,
  }));
  tools.activate(session, []);
  assert.deepEqual(session.getActiveToolNames(), []);
  tools.activate(session, ["ping"]);
  assert.deepEqual(session.getActiveToolNames(), ["ping"]);
  const updates = [];
  const output = await session.agent.state.tools[0].execute("pi-call", { text: "hello" }, undefined, update => updates.push(update));
  assert.equal(output.details.toolCallId, "pi-call");
  assert.equal(updates[0].details.requestId, output.details.envelope.requestId);
  assert.equal(output.details.envelope.delivery, "committed");
  assert.equal(output.details.envelope.value.text, "hello");
  console.log("Pi session registered, deactivated, reactivated and executed the pinned Harness tool.");
} finally {
  tools.dispose();
  session?.dispose();
  await rm(cwd, { recursive: true, force: true });
}

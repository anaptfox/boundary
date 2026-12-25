// Opt-in windowless runtime check. Both ports are real Electron MessagePortMain
// objects. An injected receiver replaces the renderer-to-main handoff.
require("tsx/esm/api").register();
const { app, MessageChannelMain } = require("electron");
const { EventEmitter, once } = require("node:events");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const { resolve } = require("node:path");
if (process.platform === "darwin") app.setActivationPolicy("prohibited");

async function smoke() {
  await app.whenReady();
  const load = name => import(pathToFileURL(resolve(__dirname, "../../packages/dist", name)).href);
  const { createMessagePortFetch } = await load("harness.js");
  const { adaptElectronMessagePort, installElectronMessagePortBridge } = await load("harness/electron.js");
  const { port1, port2 } = new MessageChannelMain();
  const ipc = new EventEmitter();
  const bridge = installElectronMessagePortBridge(ipc, async request =>
    new Response(await request.text()), "proof", { validateSender: event => event.ports[0] === port1 });
  const client = createMessagePortFetch(adaptElectronMessagePort(port2), { timeoutMs: 3000 });
  try {
    ipc.emit(bridge.channel, { ports: [port1] });
    const result = await client.fetch(new Request("http://harness.local/echo", { method: "POST", body: "hi" }));
    assert.equal(await result.text(), "hi");
    assert.equal(bridge.activePorts, 1);
    const closed = once(port1, "close", { signal: AbortSignal.timeout(3000) });
    client.dispose();
    port2.close();
    await closed;
    assert.equal(bridge.activePorts, 0);
    console.log("Electron", process.versions.electron, "MessageChannelMain round trip and peer cleanup passed");
  } finally {
    client.dispose();
    bridge.dispose();
    port2.close();
  }
}
smoke().then(() => app.exit(0), error => { console.error(error); app.exit(1); });

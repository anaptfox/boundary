import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";
import { fetchTransport } from "@foxworth/boundary/http";
import {
  createHandoffInvocation, validateHandoffResponse, validateProjectionBindingManifest,
} from "@foxworth/boundary/handoff";

// The native child alone owns the listener. It accepts nine one-shot connections.
// The process deadline also covers a peer that never finishes its request.
const server = spawn(process.argv[2], [], {
  stdio: ["ignore", "pipe", "inherit"], timeout: 15_000, killSignal: "SIGKILL",
});
const closed = once(server, "close");
const lines = createInterface({ input: server.stdout });

async function raw(port, parts) {
  const socket = createConnection({ host: "127.0.0.1", port });
  socket.setTimeout(3_000, () => socket.destroy(new Error("Blood HTTP socket timed out")));
  try {
    await once(socket, "connect");
    socket.setNoDelay();
    const chunks = [];
    const received = once(socket, "end");
    socket.on("data", chunk => chunks.push(chunk));
    for (const part of parts) {
      socket.write(part);
      await setImmediate();
    }
    await received;
    const response = Buffer.concat(chunks).toString("utf8");
    const [head, body] = response.split("\r\n\r\n");
    assert.match(head, /\r\nConnection: close/i);
    assert.equal(Number(head.match(/\r\nContent-Length: (\d+)/i)?.[1]), Buffer.byteLength(body));
    return { status: Number(head.split(" ")[1]), body };
  } finally {
    socket.destroy();
  }
}

try {
  const port = Number((await lines[Symbol.asyncIterator]().next()).value);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const baseUrl = "http://127.0.0.1:" + port + "/api";
  const client = fetchTransport({ baseUrl });
  const manifest = validateProjectionBindingManifest(await client.inspect());
  assert.equal(manifest.installationId, "deploy:http");
  const etag = JSON.stringify(manifest.bindingDigest);
  assert.deepEqual(await client.inspect({ ifNoneMatch: etag }), { notModified: true, etag });

  const release = { version: "v2🌱" };
  const read = await createHandoffInvocation(manifest, "app.live", "direct", null);
  const preview = await createHandoffInvocation(manifest, "app.promote", "request", release);
  const write = await createHandoffInvocation(manifest, "app.promote", "direct", release);
  const invoke = async sent => (await validateHandoffResponse(manifest, sent, await client.invoke(sent))).result;
  assert.deepEqual(await invoke(read), { kind: "returned", value: "v1" });
  assert.deepEqual(await invoke(preview), { kind: "proposed", proposal: release });
  assert.deepEqual(await invoke(write), { kind: "denied", code: "CALL_NOT_ADMITTED" });
  await assert.rejects(client.invoke({ ...read, installationId: "stale" }),
    error => error.code === "STALE_INSTALLATION" && error.certainty === "not-started");

  // Separate writes can split the HTTP header separator or a UTF-8 scalar.
  const prefix = "POST /api/invoke HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n";
  const payload = Buffer.from(JSON.stringify(preview));
  const cut = payload.indexOf("🌱") + 1;
  assert.ok(cut > 0);
  const fragmented = await raw(port, [
    prefix + "Content-Length: " + payload.length + "\r\n\r", "\n", payload.subarray(0, cut), payload.subarray(cut),
  ]);
  assert.equal(fragmented.status, 202);
  assert.deepEqual((await validateHandoffResponse(manifest, preview, JSON.parse(fragmented.body))).result,
    { kind: "proposed", proposal: release });

  for (const headers of ["Content-Length: 0\r\nContent-Length: 1", "Content-Length: 65537"]) {
    assert.deepEqual(await raw(port, [prefix + headers + "\r\n\r\n"]), { status: 400, body: "" });
  }
  assert.deepEqual(await closed, [0, null]);
  console.log("Blood native loopback HTTP passed manifest, cache, read, proposal, denial, stale pins and bounded framing.");
} finally {
  lines.close();
  if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
  await closed;
}

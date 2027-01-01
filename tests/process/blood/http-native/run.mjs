import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fetchTransport } from "@foxworth/boundary/http";
import {
  createHandoffInvocation, validateHandoffResponse, validateProjectionBindingManifest,
} from "@foxworth/boundary/handoff";

const binary = process.argv[2];

function start(env = {}) {
  const server = spawn(binary, [], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(server, "close");
  const lines = createInterface({ input: server.stdout });
  return { server, closed, lines };
}

async function stop(server, closed) {
  if (server.exitCode === null && server.signalCode === null) server.kill("SIGTERM");
  const result = await Promise.race([
    closed,
    delay(3_000).then(() => {
      server.kill("SIGKILL");
      return closed;
    }),
  ]);
  return result;
}

async function raw(port, parts, timeout = 3_000) {
  const socket = createConnection({ host: "127.0.0.1", port });
  socket.setTimeout(timeout, () => socket.destroy(new Error("Blood HTTP socket timed out")));
  try {
    await once(socket, "connect");
    socket.setNoDelay();
    const chunks = [];
    const received = once(socket, "end");
    socket.on("data", chunk => chunks.push(chunk));
    for (const part of parts) {
      socket.write(part);
      await delay(0);
    }
    await received;
    const response = Buffer.concat(chunks).toString("utf8");
    const [head, body] = response.split("\r\n\r\n");
    assert.match(head, /\r\nConnection: close/i);
    if (body.length || /\r\nContent-Length:/i.test(head)) {
      assert.equal(Number(head.match(/\r\nContent-Length: (\d+)/i)?.[1]), Buffer.byteLength(body ?? ""));
    }
    return { status: Number(head.split(" ")[1]), body: body ?? "" };
  } finally {
    socket.destroy();
  }
}

async function hold(port) {
  const socket = createConnection({ host: "127.0.0.1", port });
  await once(socket, "connect");
  socket.write("GET /api/manifest HTTP/1.1\r\nHost: localhost\r\n");
  return socket;
}

const primary = start();
try {
  const port = Number((await primary.lines[Symbol.asyncIterator]().next()).value);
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

  const hung = await hold(port);
  const hungClosed = once(hung, "close");
  hung.end();
  await Promise.race([hungClosed, delay(500)]);
  assert.deepEqual(await invoke(read), { kind: "returned", value: "v1" });

  assert.deepEqual(await stop(primary.server, primary.closed), [0, null]);
  await assert.rejects(client.inspect(), error => error instanceof Error);
} finally {
  primary.lines.close();
  if (primary.server.exitCode === null && primary.server.signalCode === null) primary.server.kill("SIGKILL");
  await primary.closed;
}

const deadline = start({ HTTP_REQUEST_TIMEOUT_MS: "200" });
try {
  const port = Number((await deadline.lines[Symbol.asyncIterator]().next()).value);
  const socket = await hold(port);
  const ended = once(socket, "end");
  const timed = await Promise.race([
    ended.then(() => "closed"),
    delay(2_000).then(() => "open"),
  ]);
  assert.equal(timed, "closed");
  socket.destroy();
  const client = fetchTransport({ baseUrl: "http://127.0.0.1:" + port + "/api" });
  const manifest = validateProjectionBindingManifest(await client.inspect());
  assert.equal(manifest.installationId, "deploy:http");
  assert.deepEqual(await stop(deadline.server, deadline.closed), [0, null]);
} finally {
  deadline.lines.close();
  if (deadline.server.exitCode === null && deadline.server.signalCode === null) deadline.server.kill("SIGKILL");
  await deadline.closed;
}

const limited = start({ HTTP_MAX_CONNECTIONS: "1", HTTP_REQUEST_TIMEOUT_MS: "2000" });
try {
  const port = Number((await limited.lines[Symbol.asyncIterator]().next()).value);
  const first = await hold(port);
  const second = createConnection({ host: "127.0.0.1", port });
  await once(second, "connect");
  const secondEnded = once(second, "end");
  const extra = await Promise.race([
    secondEnded.then(() => "closed"),
    delay(1_000).then(() => "open"),
  ]);
  assert.equal(extra, "closed");
  second.destroy();
  first.destroy();
  await delay(50);
  const client = fetchTransport({ baseUrl: "http://127.0.0.1:" + port + "/api" });
  const manifest = validateProjectionBindingManifest(await client.inspect());
  assert.equal(manifest.installationId, "deploy:http");
  assert.deepEqual(await stop(limited.server, limited.closed), [0, null]);
} finally {
  limited.lines.close();
  if (limited.server.exitCode === null && limited.server.signalCode === null) limited.server.kill("SIGKILL");
  await limited.closed;
}

console.log("Blood native HTTP host passed manifest, cache, invoke, framing, deadline, connection cap and SIGTERM shutdown.");

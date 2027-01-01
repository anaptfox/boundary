import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { BusClient } from "@foxworth/boundary/bus";
import { createReachRecord } from "@foxworth/boundary/reach";
import lifecycle from "../../../conformance/v1/host-lifecycle.json" with { type: "json" };

// Keep both paths below sockaddr_un.sun_path on macOS. mkdtemp creates
// the private directory (0700). Only the fixture owns the manifest endpoint.
const root = mkdtempSync("/tmp/blood-bus-");
const socket = join(root, "bus");
const path = join(root, "surface");
const { binding } = lifecycle.artifacts;
let body = JSON.stringify(binding);
let requests = 0;
const surface = createServer((request, response) => {
  assert.equal(request.url, "/api/manifest");
  assert.equal(request.method, "GET");
  ++requests;
  response.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  response.end(body);
});
const clients = [];
let child, closed, raw;
async function connect() {
  const client = await BusClient.connect(socket);
  clients.push(client);
  return client;
}

async function exercise() {
  surface.listen(path);
  await once(surface, "listening");
  child = spawn(process.argv[2], [], {
    env: { BUS_PATH: socket, SURFACE_PATH: path }, stdio: ["ignore", "pipe", "inherit"],
  });
  closed = once(child, "close");
  const [ready] = await once(child.stdout, "data");
  assert.equal(ready.toString(), "listening\n");
  const record = await createReachRecord(binding.bindingDigest, binding.installationId, [
    { kind: "unix", path, base: "/api" },
  ]);
  const owner = await connect();
  const other = await connect();
  assert.deepEqual(await other.list(), []);
  await assert.rejects(owner.register({ ...record, reachDigest: "bogus" }), /REGISTER_REFUSED/);
  assert.equal(requests, 0, "reject invalid records before dialing");
  const falseClaim = await createReachRecord("sha256:" + "f".repeat(64), record.installationId, record.transports);
  await assert.rejects(owner.register(falseClaim), /NOT_POSSESSED/);
  assert.equal(requests, 1);
  assert.deepEqual(await owner.list(), []);
  await owner.register(record);
  await owner.register(record);
  assert.deepEqual(await other.list(), [record]);
  await assert.rejects(other.register(record), /REGISTER_REFUSED/);
  await assert.rejects(other.unregister(record.bindingDigest), /UNREGISTER_REFUSED/);
  assert.deepEqual(await owner.list(), [record]);
  await owner.unregister(record.bindingDigest);
  await assert.rejects(owner.unregister(record.bindingDigest), /UNREGISTER_REFUSED/);
  assert.deepEqual(await other.list(), []);
  await owner.register(record);
  body = JSON.stringify({ ...binding, bindingDigest: falseClaim.bindingDigest });
  await assert.rejects(owner.register(falseClaim), /NOT_POSSESSED/);
  assert.deepEqual(await other.list(), [record]);
  body = JSON.stringify(binding);

  // Closing the registering socket withdraws its addresses without a heartbeat.
  owner.close();
  for (let i = 0; i < 100 && (await other.list()).length; ++i) await delay(10);
  assert.deepEqual(await other.list(), []);
  await other.register(record);
  assert.deepEqual(await other.list(), [record]);

  raw = createConnection(socket);
  await once(raw, "connect");
  const lines = createInterface({ input: raw })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  raw.write('{"op":"list","op":"list"}\n{"op":"invoke"}\n');
  raw.write(Buffer.from([255, 10]));
  raw.write("x".repeat(65537) + '\n{"op":"li');
  for (const code of ["INVALID_REQUEST", "INVALID_REQUEST", "INVALID_REQUEST", "LINE_TOO_LONG"]) {
    assert.equal((await read()).code, code);
  }
  raw.write('st"}\n');
  assert.deepEqual(await read(), { status: "ok", records: [record] });
  await other.unregister(record.bindingDigest);
  console.log("TypeScript BusClient passed native Blood Unix registration, manifest proof, ownership, disconnect and bounded framing.");
}

let timer;
try {
  await Promise.race([
    exercise(),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Bus fixture timed out")), 10_000); }),
  ]);
} finally {
  clearTimeout(timer);
  raw?.destroy();
  for (const client of clients) client.close();
  child?.kill();
  await closed;
  surface.closeAllConnections();
  surface.close();
  rmSync(root, { recursive: true, force: true });
}

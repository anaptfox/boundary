import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { BusClient } from "@foxworth/boundary/bus";
import { createReachRecord } from "@foxworth/boundary/reach";
import lifecycle from "../../../conformance/v1/host-lifecycle.json" with { type: "json" };

const binary = process.argv[2];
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

function start(env = {}) {
  const proc = spawn(binary, [], {
    env: { ...process.env, BUS_PATH: socket, SURFACE_PATH: path, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  return { proc, closed: once(proc, "close") };
}

async function stop(proc, closedProc) {
  if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
  return Promise.race([
    closedProc,
    delay(3_000).then(() => {
      proc.kill("SIGKILL");
      return closedProc;
    }),
  ]);
}

async function connect() {
  const client = await BusClient.connect(socket);
  clients.push(client);
  return client;
}

async function exercise() {
  surface.listen(path);
  await once(surface, "listening");
  ({ proc: child, closed } = start());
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

  const rival = start({ BUS_BIND_ONLY: "1" });
  const rivalExit = await Promise.race([rival.closed, delay(2_000).then(() => "timeout")]);
  assert.notEqual(rivalExit, "timeout");
  assert.notEqual(rivalExit[0], 0);
  const still = await connect();
  assert.deepEqual(await still.list(), []);

  assert.deepEqual(await stop(child, closed), [0, null]);
  assert.equal(existsSync(socket), false, "shutdown removes the owned socket");
  console.log("TypeScript BusClient passed native Blood Unix registration, manifest proof, ownership, disconnect, bounded framing and SIGTERM shutdown.");
}

async function leftoverAndIdle() {
  writeFileSync(socket, "keep me");
  const occupied = start({ BUS_BIND_ONLY: "1" });
  assert.notEqual((await occupied.closed)[0], 0);
  assert.equal(readFileSync(socket, "utf8"), "keep me");
  rmSync(socket);
  symlinkSync("dangling", socket);
  const linked = start({ BUS_BIND_ONLY: "1" });
  assert.notEqual((await linked.closed)[0], 0);
  assert.ok(lstatSync(socket).isSymbolicLink());
  rmSync(socket);

  const crashed = start();
  await once(crashed.proc.stdout, "data");
  crashed.proc.kill("SIGKILL");
  await crashed.closed;
  assert.ok(lstatSync(socket).isSocket());
  const restarted = start({ BUS_IDLE_TIMEOUT_MS: "200" });
  const [ready] = await once(restarted.proc.stdout, "data");
  assert.equal(ready.toString(), "listening\n");
  const idle = createConnection(socket);
  await once(idle, "connect");
  const idleClosed = once(idle, "close");
  const idleState = await Promise.race([
    idleClosed.then(() => "closed"),
    delay(2_000).then(() => "open"),
  ]);
  assert.equal(idleState, "closed");
  idle.destroy();
  const client = await BusClient.connect(socket);
  assert.deepEqual(await client.list(), []);
  client.close();
  rmSync(socket);
  writeFileSync(socket, "replacement");
  assert.deepEqual(await stop(restarted.proc, restarted.closed), [0, null]);
  assert.equal(readFileSync(socket, "utf8"), "replacement");
}

let timer;
try {
  await Promise.race([
    exercise().then(leftoverAndIdle),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Bus fixture timed out")), 20_000); }),
  ]);
} finally {
  clearTimeout(timer);
  raw?.destroy();
  for (const client of clients) client.close();
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await closed;
  surface.closeAllConnections();
  surface.close();
  rmSync(root, { recursive: true, force: true });
}

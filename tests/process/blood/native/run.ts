import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHandoffInvocation, validateHandoffResponse, validateProjectionBindingManifest,
} from "@foxworth/boundary/handoff";

const root = mkdtempSync(join(tmpdir(), "boundary-blood-native-"));
const executable = join(root, "deploy");
const source = join(import.meta.dirname, "../../../..");
const host = join(root, "host");
function send(message: unknown, role = "owner") {
  return execFileSync(executable, [], {
    cwd: root, env: { NODE_ENV: "test", HOME: root, ROLE: role },
    input: message === "inspect" ? message : JSON.stringify(message),
    encoding: "utf8", timeout: 5_000, maxBuffer: 262144,
  });
}

try {
  mkdirSync(host);
  const library = join(source, "blood");
  mkdirSync(join(root, "blood"));
  for (const entry of readdirSync(library, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".blood") && !entry.name.endsWith("_tests.blood")) {
      copyFileSync(join(library, entry.name), join(root, "blood", entry.name));
    }
  }
  for (const name of ["package.blood", "process.blood"]) {
    copyFileSync(join(import.meta.dirname, name), join(host, name));
  }
  copyFileSync(join(source, "examples/snippets/blood/host.blood"), join(host, "host.blood"));
  writeFileSync(join(root, "workspace.blood"), 'Workspace { members: ["blood", "host"] }\n');
  execFileSync(process.env.BLOOD_BIN ?? "blood", ["build", "deploy.main", "-o", executable], {
    cwd: host, env: { ...process.env, HOME: root }, stdio: "inherit", timeout: 90_000,
  });

  execFileSync(join(source, "target/debug/examples/blood_caller"), [executable], {
    cwd: root, stdio: "inherit", timeout: 15_000,
  });
  const manifest = validateProjectionBindingManifest(JSON.parse(send("inspect")));
  const promote = await createHandoffInvocation(manifest, "app.promote", "direct", { version: "v2" });
  const preview = await createHandoffInvocation(manifest, "app.promote", "request", { version: "v2" });
  const live = await createHandoffInvocation(manifest, "app.live", "direct", null);
  for (const [request, role, expected] of [
    [live, "guest", { kind: "returned", value: "v1" }],
    [promote, "guest", { kind: "denied", code: "CALL_NOT_ADMITTED" }],
    [preview, "guest", { kind: "proposed", proposal: { version: "v2" } }],
    [promote, "owner", { kind: "returned", value: { version: "v2" } }],
  ] as const) {
    const reply = await validateHandoffResponse(manifest, request, JSON.parse(send(request, role)));
    assert.deepEqual(reply.result, expected);
  }
  assert.equal(send({ ...promote, realizationId: "stale" }), "rejected");
  assert.equal(send({ ...promote, input: { version: "v2", owner: true } }), "rejected");
  const sent = JSON.parse(send({ manifest }, "caller"));
  assert.deepEqual(sent, promote);
  const response = JSON.parse(send(sent));
  assert.deepEqual(JSON.parse(send({ manifest, response }, "caller")), { kind: "returned", value: { version: "v2" } });
  assert.equal(send({ manifest, response: { ...response, installationId: "wrong" } }, "caller"), "rejected");
  // A method outside the supported authoring profile must fail the derive,
  // never disappear silently from an otherwise valid generated contract.
  const service = join(host, "host.blood");
  const original = readFileSync(service, "utf8");
  for (const [signature, diagnostic] of [
    ["fn promote(version: Release, extra: str) -> Release", /Expected zero or one input/],
    ["fn promote(version: f32) -> Release", /Unsupported Boundary wire type/],
    ["fn promote(version: Release) -> Release fails { Bad }", /Boundary failures require named records/],
  ] as const) {
    const invalid = original.replace("fn promote(version: Release) -> Release", signature);
    writeFileSync(service, invalid + "\nenum Bad { Positional(str) }\n");
    const rejected = spawnSync(process.env.BLOOD_BIN ?? "blood", ["check"], {
      cwd: host, env: { ...process.env, HOME: root }, encoding: "utf8", timeout: 90_000,
    });
    if (rejected.error) throw rejected.error;
    assert.equal(rejected.signal, null);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr + rejected.stdout, diagnostic);
  }
  console.log("TypeScript and Blood callers verified a native two-operation Blood host and rejected stale pins.");
} finally {
  rmSync(root, { recursive: true, force: true });
}

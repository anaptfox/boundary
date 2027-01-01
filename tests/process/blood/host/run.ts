import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectionClient, type ClientTransport } from "@foxworth/boundary/client";
import {
  createHandoffInvocation,
  executeHandoff,
  validateHandoffResponse,
} from "@foxworth/boundary/handoff";
import { generateShopBinding } from "../../../../examples/concepts/blood/host/binding.ts";
import { stageProgram } from "../../../../examples/concepts/blood/workspace.ts";
import { binding, quote } from "../../../../examples/concepts/blood/host/shop.ts";

// Source checks in anomalyco/blood v0.0.19 (2d107f137191b2c89b36998034017627a48fbf34)
// - Derived service metadata and layers: compiler/query/stage/derive_items_tests.blood:1166–1196,
//   compiler/check/layer_state_tests.blood:358–375.
// - Closed envelopes, raw order input and duplicate keys: compiler/std_tests/json_tag_deny_tests.blood:443–464,
//   std/json_derive_tests.blood:1772–1791 and 2281–2293.
// - Bounded stdin, stderr and optional role: std/sys/stdio_tests.blood:64–83 and 172–182,
//   std/sim/env_tests.blood:432–444.
const blood = process.env.BLOOD_BIN ?? "blood";
const { manifest } = binding;
const call = await createHandoffInvocation(manifest, quote.interactionId, "direct", { quantity: 2 });
assert.equal(manifest.bindingDigest, "sha256:efb573bdbb8e492178f6c0633b9a4aec523165f5320ba71f94a781c79464658c");

const cwd = mkdtempSync(join(tmpdir(), "boundary-blood-host-"));
const executable = join(cwd, "pricing");
const compiler = { cwd: join(cwd, "host"), env: { ...process.env, HOME: cwd }, timeout: 90_000 };

function launch(input: string | Buffer, member: boolean) {
  // The launcher controls the role independently of the invocation and parent environment.
  const child = spawnSync(executable, [], {
    cwd,
    env: { NODE_ENV: "test", HOME: cwd, SHOP_ACTOR: member ? "member" : undefined },
    input,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 65_536,
  });
  if (child.error) throw child.error;
  assert.equal(child.signal, null);
  return child;
}

function send(input: string, member: boolean) {
  const { status, stdout, stderr } = launch(input, member);
  assert.equal(status, 0, stderr);
  assert.ok(stderr === "" || stderr === "dispatch\n", stderr);
  return { body: stdout, ran: stderr === "dispatch\n" };
}

const dispatches: boolean[] = [];
function transport(member: boolean): ClientTransport {
  return {
    async inspect() {
      const response = send("inspect", member);
      assert.equal(response.ran, false);
      return JSON.parse(response.body);
    },
    async invoke(invocation) {
      const response = send(JSON.stringify(invocation), member);
      dispatches.push(response.ran);
      // ProjectionClient validates the untrusted outcome against the exact invocation.
      return JSON.parse(response.body);
    },
  };
}

async function checkClient() {
  const member = createProjectionClient(transport(true));
  const guest = createProjectionClient(transport(false));
  assert.deepEqual(await member.inspect(), manifest);
  assert.deepEqual(await guest.inspect(), manifest);
  const price = await member.call(quote, { quantity: 2 });
  assert.equal(price.totalCents, 500);
  await assert.rejects(member.call(quote, { quantity: 100 }), {
    value: { code: "insufficient_stock", details: { available: 99 } },
  });
  await assert.rejects(guest.call(quote, { quantity: 1 }), {
    code: "CALL_NOT_ADMITTED", certainty: "not-started",
  });
  assert.deepEqual(dispatches, [true, true, false]);
  console.log("TypeScript → Blood shop.quote returned 500 cents, declared a shortage and denied a guest");

  // Losing a response after dispatch must never turn into a retry or a known refusal.
  const good = transport(true);
  for (const phase of ["response", "transport"]) {
    const broken = createProjectionClient({
      inspect: good.inspect,
      async invoke(invocation) {
        const outcome = await good.invoke(invocation);
        if (phase === "transport") throw new Error("Dropped after dispatch");
        return { ...outcome, realizationId: "other" as typeof outcome.realizationId };
      },
    });
    const before = dispatches.length;
    await assert.rejects(broken.call(quote, { quantity: 1 }), { certainty: "unknown", phase });
    assert.deepEqual(dispatches.slice(before), [true]);
  }
}

async function compareHosts() {
  let count = 0;
  for (const member of [true, false]) {
    for (const quantity of [1, 2, 98, 99, 100, 1000]) {
      const invocation = { ...call, input: { quantity } };
      const reference = await executeHandoff(binding, invocation, member);
      const response = send(JSON.stringify(invocation), member);
      assert.equal(response.ran, member);
      const outcome = await validateHandoffResponse(manifest, invocation, JSON.parse(response.body));
      assert.deepEqual(outcome, reference);
      count++;
    }
  }
  console.log(count, "Blood outcomes matched the TypeScript host");
}

async function checkRejections() {
  const invalid = [
    null, {}, { quantity: "2" }, { quantity: -1 }, { quantity: 0 },
    { quantity: 1001 }, { quantity: 1.25 }, { quantity: 2, actor: "member" },
  ];
  for (const input of invalid) {
    const invocation = { ...call, input };
    const response = send(JSON.stringify(invocation), true);
    assert.equal(response.ran, false);
    const outcome = await validateHandoffResponse(manifest, invocation, JSON.parse(response.body));
    assert.equal(outcome.certainty, "not-started");
    assert.deepEqual(outcome.result, { kind: "fault", cause: "invalid-input" });
  }

  const stale = "sha256:" + "0".repeat(64);
  const mutations = [
    { version: 2 }, { interactionId: "shop.buy" }, { mode: "request" }, { bindingDigest: stale },
    { installationId: "other" }, { realizationId: "other" },
    { expectedContractDigest: stale }, { actualContractDigest: stale },
  ];
  for (const mutation of mutations) {
    const frame = JSON.stringify({ ...call, ...mutation });
    assert.deepEqual(send(frame, true), { body: "rejected-pin", ran: false });
  }

  const frame = JSON.stringify(call);
  // The envelope keeps raw input so the typed decoder can refuse duplicate keys.
  const duplicate = frame.replace('"quantity":2', '"quantity":1,"quantity":2');
  assert.notEqual(duplicate, frame);
  const refused = send(duplicate, true);
  assert.equal(refused.ran, false);
  const outcome = await validateHandoffResponse(manifest, call, JSON.parse(refused.body));
  assert.deepEqual(outcome.result, { kind: "fault", cause: "invalid-input" });
  const badFrames = [
    "{",
    JSON.stringify({ ...call, actor: "member" }),
    JSON.stringify({ ...call, requestMeta: {} }),
    frame.replace('"version":1', '"version":1,"version":1'),
  ];
  for (const badFrame of badFrames) {
    assert.deepEqual(send(badFrame, false), { body: "rejected-frame", ran: false });
  }

  const limit = 16 * 1024;
  assert.equal(send(frame.padEnd(limit), true).ran, true);
  for (const malformed of [frame.padEnd(limit + 1), Buffer.from([0xff])]) {
    const child = launch(malformed, true);
    assert.notEqual(child.status, 0);
    assert.equal(child.stdout, "");
    assert.ok(!child.stderr.includes("dispatch"));
  }
  console.log("Blood rejected invalid orders, stale identity, injected fields and bad frames before dispatch");
}

function checkDerive() {
  const profile = [quote.interactionId, quote.inputArity, "Order", "Quote", "Shortage"];
  assert.deepEqual(send("metadata", false), { body: profile.join("|"), ran: false });

  // Mutate only the temporary copy and require the specific derive diagnostic.
  const file = join(compiler.cwd, "host.blood");
  const widened = readFileSync(file, "utf8").replace(
    "pub service Pricing {", "pub service Pricing {\n    fn hidden() -> u64 { 0u64 }",
  );
  writeFileSync(file, widened);
  const result = spawnSync(blood, ["build", "shop.main", "-o", join(cwd, "widened")], {
    ...compiler, encoding: "utf8",
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /Boundary requires exactly one operation without mounts/);
}

try {
  const program = stageProgram(cwd, "host");
  writeFileSync(join(program, "binding.blood"), await generateShopBinding());
  execFileSync(blood, ["build", "shop.main", "-o", executable], { ...compiler, stdio: "inherit" });
  await checkClient();
  await compareHosts();
  await checkRejections();
  checkDerive();
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

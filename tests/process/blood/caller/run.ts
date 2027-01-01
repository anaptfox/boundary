import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createHandoffInvocation, executeHandoff, validateHandoffResponse, validateProjectionBindingManifest } from "@foxworth/boundary/handoff";
import { normalizeJson } from "@foxworth/boundary/program";
import { callBlood, CallerExit, withCaller, type Target } from "../../../../examples/concepts/blood/bridge.ts";
import { generate } from "../../../../examples/concepts/blood/caller/generate.ts";
import { nativeTodo } from "../../../typescript/cross-language/native.ts";
import scenario from "../../../typescript/cross-language/scenarios.v1.json";
import { startRustTodo } from "../../../typescript/cross-language/transport.ts";
import faults from "../../../conformance/v1/fault-legality.json";
import { requestHost } from "./request.ts";
import { rustList } from "./rust.ts";

const { binding } = await nativeTodo();
const ts = {
  manifest: binding.manifest,
  invoke: sent => executeHandoff(binding, sent, undefined),
} satisfies Target;
const generated = generate(ts.manifest);
const snapshot = new URL("../../../../examples/concepts/blood/caller/generated.blood", import.meta.url);
if (process.argv.includes("--write")) {
  writeFileSync(snapshot, generated);
  process.exit(0);
}
assert.equal(generated, readFileSync(snapshot, "utf8"), "Review Todo service drift before regenerating");

// Neither a timeout nor rejection by the TypeScript bridge can pass a Blood refusal check.
async function refused(call: Promise<unknown>, stage: CallerExit["stage"], cause?: Error) {
  await assert.rejects(call, error => {
    assert(error instanceof CallerExit, String(error));
    assert.equal(error.stage, stage, error.message);
    assert.equal(error.cause, cause);
    assert.equal(error.certainty, stage === "response" ? "unknown" : "not-started");
    assert.equal(error.message.includes("certainty=unknown"), stage === "response", error.message);
    return true;
  });
}

// Replay the reviewed matrix through the compiled decoder in both modes.
// A synthetic peer supplies outcomes only. No action is executed here.
async function faultChecks(binary: string, target: Target, mode: "direct" | "request") {
  assert.equal(faults.version, 1);
  assert.equal(faults.cases.length, 10);
  for (const { cause, [mode]: allowed } of faults.cases) {
    for (const certainty of ["not-started", "not-completed", "completed", "unknown"]) {
      const result = { kind: "fault", cause };
      const call = callBlood(binary, {
        manifest: target.manifest,
        async invoke({ input: _input, ...identity }) {
          assert.equal(identity.mode, mode);
          return { ...identity, certainty, result };
        },
      }, "todos.create", { title: "fault check" });
      if (allowed.includes(certainty)) {
        const outcome = await call;
        assert.equal(outcome.certainty, certainty);
        assert.deepEqual(outcome.result, result);
      } else {
        await refused(call, "response");
      }
    }
  }
}

async function checkListCallers(target: Target) {
  const request = await createHandoffInvocation(target.manifest, "todos.list", "direct", { filter: "all" });
  const outcome = await validateHandoffResponse(target.manifest, request, await target.invoke(request));
  assert.deepEqual(outcome.result, { kind: "returned", value: { items: [] } });
  assert.deepEqual(await rustList(target), { items: [] });
}

async function scenarioAgainst(binary: string, target: Target) {
  for (const step of scenario.direct.steps) {
    const reply = await callBlood(binary, target, step.interactionId, normalizeJson(step.input ?? null));
    assert.equal(reply.certainty, "completed");
    assert.deepEqual(reply.result, step.kind === "domain-error"
      ? { kind: "declared-error", code: "todo_not_found", details: step.expected }
      : { kind: "returned", value: step.expected });
  }
  const invalid = await callBlood(binary, target, "todos.create", scenario.boundary.emptyCreateInput);
  assert.equal(invalid.certainty, "not-started");
  assert(invalid.result.kind === "fault" && invalid.result.cause === "invalid-input");
  console.log(target.manifest.installationId, scenario.direct.steps.length, "Todo steps passed, empty title refused");
}

async function directChecks(binary: string) {
  const list = (target: Target) => callBlood(binary, target, "todos.list", { filter: "all" });
  await refused(callBlood(binary, ts, "todos.create", scenario.boundary.invalidCreateInput), "command");
  await refused(callBlood(binary, ts, "todos.list", { filter: "some" }), "command");
  await refused(callBlood(binary, ts, "todos.hidden"), "command");
  await refused(callBlood(binary, ts, "todos.clearCompleted", {}), "command");

  // Inject faulty replies after a real dispatch. Blood checks identity and decodes
  // the exact result variant before the SDK validates the round trip.
  const substitute = (patch: object): Target => ({
    manifest: ts.manifest,
    invoke: async sent => ({ ...await ts.invoke(sent), ...patch }),
  });
  const stale = "sha256:" + "0".repeat(64);
  for (const patch of [
    { version: 2 }, { mode: "request" }, { installationId: "other" }, { realizationId: "other" },
    { bindingDigest: stale }, { expectedContractDigest: stale }, { actualContractDigest: stale },
    { interactionId: "todos.create" }, { certainty: "unknown" },
    { result: { kind: "returned", value: { items: [], extra: true } } },
    { result: { kind: "declared-error", code: "wrong", details: { id: "x" } } },
    { certainty: "not-started", result: { kind: "denied", code: " " } },
    { certainty: "not-started", result: { kind: "denied", code: "\u00a0\ufeff" } },
    { certainty: "not-started", result: {
      kind: "fault", cause: "invalid-input", issues: [{ path: "input", message: "\u2002" }],
    } },
    { certainty: "not-started", result: {
      kind: "fault", cause: "revoked", issues: [{ path: "input", message: "not an input fault" }],
    } },
    { certainty: "not-started", result: { kind: "fault", cause: "invalid-input", issues: [] } },
    { certainty: "not-started", result: { kind: "fault", cause: "invalid-input", issues: null } },
    { certainty: "not-started", result: { kind: "proposed", proposal: "x" } },
    { certainty: "unknown", result: { kind: "fault", cause: "revoked" } },
  ]) await refused(list(substitute(patch)), "response");

  for (const patch of [
    { certainty: "not-started", result: { kind: "denied", code: "restricted" } },
    { certainty: "not-completed", result: { kind: "fault", cause: "realization-failed" } },
    { certainty: "unknown", result: { kind: "fault", cause: "realization-failed" } },
  ]) {
    const { certainty, result } = await list(substitute(patch));
    assert.deepEqual({ certainty, result }, patch);
  }

  const lost = new Error("transport disconnected after dispatch");
  for (const failure of [undefined, lost]) {
    const title = failure ? "rejected transport" : "lost reply";
    let sends = 0;
    const dropReply: Target = {
      manifest: ts.manifest,
      async invoke(sent) {
        sends++;
        await ts.invoke(sent);
        if (failure) throw failure;
        return undefined;
      },
    };
    await refused(callBlood(binary, dropReply, "todos.create", { title }), "response", failure);
    assert.equal(sends, 1);
  }
  assert.deepEqual((await list(ts)).result, {
    kind: "returned", value: { items: [
      { completed: false, id: "todo-3", title: "lost reply" },
      { completed: false, id: "todo-4", title: "rejected transport" },
    ] },
  });
  console.log("EOF and transport rejection after create both left one write and an uncertain caller");
}

const requests = requestHost();
const member = requests.target(true);
// A valid request-only manifest lacks the seven native direct handles.
await assert.rejects(rustList(member), /Rust Todo manifest rejected: .*WrongBinding/);
assert.deepEqual(requests.count, { proposals: 0, applied: 0 });
const preview = generate(member.manifest);
assert(!preview.includes("fn create("));
assert(preview.includes("fn request_create("));
await withCaller(preview, async binary => {
  const request = (target: Target) => callBlood(binary, target, "todos.create", { title: "preview this" });
  await faultChecks(binary, member, "request");
  const changed = requestHost("v2");
  await refused(request(changed.target(true)), "identity");
  assert.deepEqual(changed.count, { proposals: 0, applied: 0 });
  const proposal = await request(member);
  assert.equal(proposal.certainty, "not-started");
  assert.deepEqual(proposal.result, { kind: "proposed", proposal: "preview this" });
  await refused(request({
    manifest: member.manifest,
    async invoke(sent) {
      const reply = await member.invoke(sent);
      return { ...reply, certainty: "completed", result: {
        kind: "returned", value: { id: "x", title: "preview this", completed: false },
      } };
    },
  }), "response");
  assert.equal((await request(requests.target(false))).result.kind, "denied");
  requests.revoke();
  assert.deepEqual((await request(member)).result, { kind: "fault", cause: "revoked" });
  assert.deepEqual(requests.count, { proposals: 2, applied: 0 });
  console.log("Blood request-only caller", requests.count);
});

await withCaller(generated, async binary => {
  await faultChecks(binary, ts, "direct");
  await scenarioAgainst(binary, ts);
  await checkListCallers(ts);
  // An otherwise well-formed response with a different realization must
  // fail in Rust even though the bridge forwards the bytes unchanged.
  await assert.rejects(rustList({
    manifest: ts.manifest,
    async invoke({ input: _input, ...identity }) {
      return { ...identity, realizationId: "fixture/stale", certainty: "completed",
        result: { kind: "returned", value: { items: [] } } };
    },
  }), /Rust Todo response rejected: .*InvalidOutcome/);
  await directChecks(binary);
  const rust = startRustTodo();
  try {
    const manifest = validateProjectionBindingManifest(await rust.transport.inspect());
    assert.notEqual(manifest.bindingDigest, ts.manifest.bindingDigest);
    assert.equal(manifest.actualProgramDigest, ts.manifest.actualProgramDigest);
    const peer: Target = { manifest, invoke: sent => rust.transport.invoke(sent) };
    await scenarioAgainst(binary, peer);
    await checkListCallers(peer);
    console.log("Rust typed todos.list passed against TypeScript and Rust, wrong projection and stale reply refused");
    const stats = await rust.request({ kind: "stats" });
    const lists = scenario.direct.steps.filter(step => step.interactionId === "todos.list").length;
    assert.partialDeepStrictEqual(stats, { calls: { "todos.create": 2, "todos.list": lists + 2 }, rows: 0 });
  } finally {
    await rust.close();
  }
});

const digest = ts.manifest.interactions.find(entry => entry.alias === "list")!.expectedContractDigest;
const outdated = generated.replace(digest, "sha256:" + "0".repeat(64));
assert.notEqual(outdated, generated);
await withCaller(outdated, binary =>
  refused(callBlood(binary, ts, "todos.list", { filter: "all" }), "identity"));

const invalid = generated.replace("Actions.create(", "Actions.unselected(");
assert.notEqual(invalid, generated);
await assert.rejects(withCaller(invalid, async () => assert.fail("compiled unselected method")),
  error => error instanceof Error && "stderr" in error && String(error.stderr).includes("no method `unselected`"));
console.log("Stale contract refused before dispatch and unselected method rejected by compiler");

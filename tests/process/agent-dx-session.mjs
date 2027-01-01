// Real JSON lines on stdin. Only the test host can supply an independent reviewer.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

const session = "examples/concepts/typescript/agent-dx/session.ts";
const key = { id: "doc-1" };
const draft = { ...key, title: "Launch brief", body: "Ready for review.", expectedRevision: 1 };
const concurrent = "A persisted document shared by the two demo sessions. Keep the budget appendix.";
const revised = { ...draft, body: concurrent + " Ready for review.", expectedRevision: 2 };
const invoke = (name, input) => ({ app: "folio", method: "invoke", name, input });

async function run(args, calls, keepOpen = false) {
  const input = [...calls.map(call => JSON.stringify(call)), "done", ""].join("\n");
  const child = spawn(process.execPath, ["--import", "tsx", ...args], {
    stdio: ["pipe", "pipe", "inherit"], timeout: 20_000,
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  // A terminal stays open after "done". The standalone CLI must exit without waiting for EOF.
  if (keepOpen) child.stdin.write(input);
  else child.stdin.end(input);
  const [code, signal] = await once(child, "close");
  assert.equal(code, 0, signal ?? "session failed");
  return output.trim().split("\n").map(line => JSON.parse(line));
}

const [catalog, saved, approved, submitted, untouched] = await run([session], [
  { app: "folio", method: "list" },
  invoke("save", draft),
  invoke("approve", draft),
  { ...invoke("draft", draft), answer: "Apply", assistantMaySave: true },
], true);
assert.deepEqual(catalog.map(tool => tool.name), ["get", "publicationStatus", "publish", "draft"]);
assert.equal(saved.kind, "unavailable");
assert.equal(approved.kind, "unavailable");
assert.equal(submitted.kind, "drafted");
assert.ok(submitted.draft.id);
assert.equal(submitted.draft.expectedRevision, 1);
assert.equal(untouched.reader.revision, 1);
assert.equal(untouched.published, false);

// The host checks the two exact drafts independently. No agent message can act as an approval.
const host = `
  import assert from "node:assert/strict";
  import { runSession } from "./${session}";
  const expected = ${JSON.stringify([draft, revised])};
  const reviewed = new Set();
  await runSession(async ({ id, ...content }) => {
    assert(!reviewed.has(id));
    reviewed.add(id);
    assert.deepEqual({ ...content, id: "doc-1" }, expected.shift());
    return "Apply";
  });
  assert.equal(reviewed.size, 2);
`;
const [completed, conflict, latest, applied, requested, status, final] = await run([
  "--input-type=module", "--eval", host, "--", "--conflict",
], [
  { app: "todo", method: "invoke", name: "complete", input: { id: 2 } },
  invoke("draft", draft),
  invoke("get", key),
  invoke("draft", revised),
  invoke("publish", { ...key, expectedRevision: 3 }),
  invoke("publicationStatus", key),
]);
assert.equal(completed.kind, "ok");
assert.equal(conflict.code, "conflict");
assert.equal(latest.value.body, concurrent);
assert.equal(applied.value.revision, 3);
assert.equal(requested.kind, "requested");
assert.equal(status.value.proposals[0].id, requested.reference.id);
assert.deepEqual(final.review, [{ ...requested.reference, state: "needs-review", revision: 3 }]);
assert.equal(final.published, false);
assert.deepEqual(final.reader, { ...key, revision: 3, body: revised.body, title: revised.title });
assert.deepEqual(final.screen.map(row => [row.id, row.completed]), [[1, false], [2, true]]);
console.log("Todo and Folio agent session verified independent approval, conflict recovery and pending publication.");

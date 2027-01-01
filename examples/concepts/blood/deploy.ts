import assert from "node:assert/strict";
import { executeHandoff } from "@foxworth/boundary/handoff";
import { createDeployExample, type Who } from "../../snippets/typescript/deploy-app.ts";
import { callBlood, withCaller } from "./bridge.ts";
import { generate } from "./caller/generate.ts";

const { host, ran } = createDeployExample();
const { agent, owner } = host.bindings;

// The TypeScript launcher supplies the actor, separately from the Blood command.
await withCaller(generate(agent.manifest), async binary => {
  const preview = await callBlood(binary, {
    manifest: agent.manifest,
    invoke: sent => executeHandoff(agent, sent, { kind: "agent" }),
  }, "app.preview");
  assert.deepEqual(preview.result, { kind: "returned", value: { version: "v2" } });
  console.log("Agent previews", preview.result);
});

// Now give the agent a copy of the owner's compiled interface. Admission still applies.
await withCaller(generate(owner.manifest), async binary => {
  const promote = (actor: Who) => callBlood(binary, {
    manifest: owner.manifest,
    invoke: sent => executeHandoff(owner, sent, actor),
  }, "app.promote");
  const refused = await promote({ kind: "agent" });
  assert.equal(refused.result.kind, "denied");
  assert.deepEqual(ran, ["preview"]);
  console.log("Agent tries to promote", refused.result);

  const promoted = await promote({ kind: "owner" });
  assert.deepEqual(promoted.result, { kind: "returned", value: { version: "v2" } });
  assert.deepEqual(ran, ["preview", "promote"]);
  console.log("Owner promotes", promoted.result);
});

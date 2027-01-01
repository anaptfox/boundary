import assert from "node:assert/strict";
import { firstOnly } from "../../../apps/typescript/todo-multisurface/lying-store";
import { swapped } from "../../../apps/typescript/document-workspace/dev/lying-store";
import { todos, folio } from "./apps";

// Ordinary application code. Each callback runs with new data and preselected test actors.
await todos.run(async ({ screen, agent }) => {
  const item = await screen.create({ title: "Ship it" });
  await agent.complete({ id: item.id });
  const visible = (await screen.list()).find(row => row.id === item.id);
  assert.equal(visible?.completed, true);
  console.log("Todo · the screen sees the completed item");
});

await folio.run(async ({ editor, reader }) => {
  const key = { id: "doc-1" } as const;
  const doc = await reader.get(key);
  await editor.save({ ...key, title: doc.title, body: "Friday", expectedRevision: doc.revision });
  const visible = await reader.get(key);
  assert.equal(visible.body, "Friday");
  console.log("Folio · the reader sees the edit at revision", visible.revision);
});

// A coding agent can use the same interface without knowing either application's storage.
for (const [app, candidate] of [[todos, firstOnly], [folio, swapped]] as const) {
  const catalog = await app.describe();
  console.log("\nAvailable calls", catalog.map(row => row.caller + "." + row.alias + " (" + row.mode + ")").join(", "));
  const result = await app.compare(candidate);
  console.log("Discovery", result.coverage);
  if (result.status === "no-evidence") console.log("No comparable cases measured");
  for (const { id, reason } of result.issues) {
    const replay = await result.rerun(id);
    assert.deepEqual(replay, result.cases.find(row => row.id === id));
    console.log("Reproduced", id, reason, JSON.stringify(replay, null, 2));
  }
}

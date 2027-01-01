import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

/** Exercise the emitted calls against the installed SDK, including both void-context arities. */
export function proveDevToolsConsumer(root) {
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: "inherit", timeout: 30_000 });
  writeFileSync(path.join(root, "my-fixture.ts"), `
import {
  admitAll, b, bindProjection, compileInteractions, defineInteraction,
  directRealizationIds, implementInteractions, installInteractions, pickProjection, projectAllDirect,
} from "@foxworth/boundary";
import { defineFixture } from "@foxworth/boundary/devtools";

const item = b.object({ title: b.string({ minLength: 1 }) });
const definitions = {
  save: defineInteraction({ id: "packed.save", input: item, output: item, changes: ["items"] }),
  get: defineInteraction({ id: "packed.get", output: item, reads: ["items"] }),
};
const compiled = compileInteractions(definitions);
const projection = projectAllDirect(compiled);
export const workspace = defineFixture(async ({ tap, caller }) => {
  let title = "initial";
  const implementations = implementInteractions<typeof definitions, void>(definitions, {
    save(input) { title = input.title; return input; },
    get() { return { title }; },
  });
  const { installation } = installInteractions<typeof definitions, void>(compiled, {
    installationId: "packed:items", implementations, realizationIds: directRealizationIds(compiled, "v1"),
  });
  const editor = bindProjection(pickProjection(projection, "save"), installation, { tap, admit: admitAll });
  const reader = bindProjection(pickProjection(projection, "get"), installation, { tap, admit: admitAll });
  if (editor.status !== "bound" || reader.status !== "bound") throw new Error("fixture did not bind");
  return {
    subject: editor.binding.connect().direct,
    callers: { editor: caller(editor.binding), reader: caller(reader.binding) },
  };
});
`);
  writeFileSync(path.join(root, "generate-readbacks.mjs"), `
import { writeFile } from "node:fs/promises";
import { planReadbacks, renderReadbacks } from "@foxworth/boundary/devtools";
import { workspace } from "./my-fixture.ts";
const plan = await planReadbacks(workspace, editor => editor.save({ title: "observed" }));
const source = renderReadbacks(plan, { fixtureModule: "./my-fixture.js", fixtureExport: "workspace" });
await writeFile("readbacks.generated.ts", source);
`);
  run("--import", import.meta.resolve("tsx"), "generate-readbacks.mjs");
  writeFileSync(path.join(root, "check-readbacks.ts"), `
import assert from "node:assert/strict";
import { check, testApp } from "@foxworth/boundary/devtools";
import { workspace } from "./my-fixture.js";
import { readbacks } from "./readbacks.generated.js";
const exercise = (editor: { save(input: { title: string }): Promise<unknown> }) => editor.save({ title: "first" });
const app = testApp(workspace, exercise);
await app.run(async ({editor, reader}) => {
  await editor.save({title: "packed"});
  assert.equal((await reader.get()).title, "packed");
});
const report = await app.compare(workspace);
assert.equal(report.cases.length, 1);
assert.equal(report.cases[0].status, "same");
assert.deepEqual(await report.rerun(report.cases[0].id), report.cases[0]);
const [probe] = (await app.probe()).cases;
assert.ok(probe.sample.status === "observed");
assert.deepEqual(probe.sample.changed, ["title"]);
assert.equal(probe.variations[0]?.status, "observed");
const rule = readbacks["editor.save.reader.get"].expect({
  savedTitle: ({ input, seen }) => seen.title === input.title,
});
const result = await check(workspace.cases, rule);
assert.equal(result.verdict, "pass");
assert.deepEqual(result.trace.calls.map(call => call.interaction), ["packed.save", "packed.get"]);
`);
  run("node_modules/typescript/bin/tsc", "--strict", "--skipLibCheck", "--types", "node", "--target", "ES2023",
    "--module", "NodeNext", "--moduleResolution", "NodeNext", "--outDir", "devtools-dist", "check-readbacks.ts");
  run("devtools-dist/check-readbacks.js");
  console.log("Packed DevTools probed, varied, compared and ran generated contextless calls.");
}

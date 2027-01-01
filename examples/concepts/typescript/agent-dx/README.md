# Test Todo and Folio with Boundary

Start with the [two test apps](./apps.ts). Each pairs a disposable fixture
with a workflow that already exists in the application. The fixtures use
in-memory todos and a temporary document store and SQLite journal.

```sh
node --import tsx examples/concepts/typescript/agent-dx/demo.ts
just probe both
```

## Write a test

```ts
import assert from "node:assert/strict";
import { todos } from "./apps";

await todos.run(async ({ screen, agent }) => {
  const item = await screen.create({ title: "Ship it" });
  await agent.complete({ id: item.id });
  const found = (await screen.list()).find(row => row.id === item.id);
  assert.equal(found?.completed, true);
});
```

The callback receives only the direct methods for each actor. Await the calls
inside the callback. Methods expire before cleanup. The [before and after
tests](../../../../tests/typescript/agent-dx.test.ts) show the corresponding
low-level calls, including the contexts the fixture supplies.

## Investigate a replacement

```ts
import { folio } from "./apps";
import { swapped } from "../../../apps/typescript/document-workspace/dev/lying-store";

const catalog = await folio.describe();
const save = await folio.describe("documents.save");
const report = await folio.compare(swapped);
for (const issue of report.issues) {
  console.log(issue.id, issue.reason, await report.rerun(issue.id));
}
```

Use `describe()` for a compact catalog. Ask for the full interaction ID to see
its input and direct result or request preview. Discovery opens a disposable
fixture and invokes no actions. A request to publish can create a proposal.
Publication itself needs human review.

Use `probe()` on one implementation. Both probing and comparison run the
workflow and synthetic writes, including clear. **Use disposable data only.**
Read the [report guide](../devtools/README.md) before turning a hint into
an assertion. The demo's swapped replacement sends the body to the title field.
Varying each field independently reproduces that mapping. The report holds
its plan in memory. Each rerun samples a fresh fixture for the selected case.
The JSON output contains evidence and case IDs. Rerunning requires the live report.

## Give an in-app agent a restricted set of tools

Keep test fixtures and the full developer catalog outside the model session.
[toolsFor](./tools.ts) is an example host adapter built on Harness discovery.
The host supplies a Binding and actor. Its tool descriptions and replies
may contain application data. Limit the Binding to what this user may see.

```sh
node --import tsx examples/concepts/typescript/agent-dx/session.ts
```

Send one JSON object per line, then `done` to see independent reader results.

```jsonl
{"app":"todo","method":"list"}
{"app":"todo","method":"describe","name":"complete"}
{"app":"todo","method":"invoke","name":"complete","input":{"id":2}}
{"app":"folio","method":"list"}
{"app":"folio","method":"invoke","name":"get","input":{"id":"doc-1"}}
{"app":"folio","method":"invoke","name":"draft","input":{"id":"doc-1","title":"Launch brief","body":"Ready for review.","expectedRevision":1}}
```

The standalone session returns the draft ID and expected revision. Its input cannot approve,
save or publish. A host can supply a separate reviewer to `runSession`.
[Folio](./folio.ts) uses the document room to apply the exact approved draft
once. A conflict requires another read, a revised draft and fresh approval.
An uncertain save stops further edits. A publication request returns a
reference for `publicationStatus`. After an interrupted request inspect status
before deciding whether another is necessary. Repeating a confirmed request
can create a second proposal.

Run `just test-agent-session` for the [process test](../../../../tests/process/agent-dx-session.mjs).
It uses scripted host decisions and a concurrent edit to exercise both
approval steps. The demo uses local fixtures and an in-memory room. Identity,
durable storage and the human review interface belong to the embedding app.

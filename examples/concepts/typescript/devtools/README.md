# Boundary DevTools for Todo and Folio

The optional [DevTools library](../../../../packages/core/devtools/index.ts) runs
in-process and returns data for the caller to present. The
[document workspace](../../../apps/typescript/document-workspace/dev/report.ts)
uses the same API with a temporary document store and SQLite journal.

## Investigate behavior without writing a rule

Start with the [typed actor examples](../agent-dx/README.md) for Todo and Folio.
Each app supplies a disposable fixture and an existing workflow.

```ts
import { testApp } from "@foxworth/boundary/devtools";
import { current, lostWrite } from "../../../apps/typescript/todo-multisurface/devtools";
import { runTodoHost } from "../../../apps/typescript/todo-multisurface/run";

const todos = testApp(current, runTodoHost);
const hints = await todos.probe();
const report = await todos.compare(lostWrite);
for (const { id, reason } of report.issues) {
  console.log(id, reason, await report.rerun(id));
}
```

These calls run the workflow and perform writes, including clear. Use fresh
test stores only. The [CLI](./probe-cli.ts) consumes the same reports.
Run `just probe todo`, `just probe folio` or `just probe both json`.

- `coverage` counts workflow calls, observed read pairs, planned cases and
  measured cases. A case groups one writer, action, reader and read method.
  Probes include pairs already observed. Generation only fills missing reads.
- `cases` contains one sample and its variations per case. If possible the
  tool tries a second seeded ID or varies one shared string field at a time.
  On one implementation it also repeats the write. A unique title may cause
  a declared error on repetition. The original observation remains available.
- `issues` identifies cases to inspect. Check both `difference.reply` and
  `difference.read`. Comparison repeats the baseline before attempting a
  replacement and matches initial reader state and input on fresh fixtures.
  Lists with unique IDs are compared by ID. A changed reply or read is worth
  reviewing even if the other stayed the same.
- `no-transition` means the samples never changed the reader's state. Both
  Todo seeds start open. To test reopen, first complete a todo, as the
  [retained rule](../../../apps/typescript/todo-multisurface/readback-rules.ts)
  does. An idempotent operation may be correct. `no-evidence` means no case
  yielded a conclusive observation.
- Field names and outcome codes can be inspected without returning raw inputs,
  replies or error details. Inferred string echoes may be intentional
  normalization. Only application expectations establish intended behavior.
  Workflow and fixture exceptions still propagate after cleanup.

## Generate and keep a behavior

Run from the workspace root with disposable fixtures. The example uses
in-memory todos and a temporary directory for each Folio store and journal.

```sh
just behaviors draft todo   # print the proposed TypeScript
just behaviors draft folio
just behaviors generate     # create missing modules, refuse to overwrite edits
just behaviors check        # verify generated source and run the current stores
just behaviors demo         # compare with six intentionally faulty stores
just behaviors json         # same comparisons as data
```

A tool can call the [generator](./generate.ts) directly. This example starts
from the existing Todo flow and its tapped fixture.

```ts
import { planReadbacks, renderReadbacks } from "@foxworth/boundary/devtools";
import { current } from "./devtools";
import { runTodoHost } from "./run";

const plan = await planReadbacks(current, runTodoHost);
const source = renderReadbacks(plan, {
  fixtureModule: "./fixture",
  fixtureExport: "current",
});
```

An editor can inspect `plan.drafts` for the caller pair, comparable fields
and structured sample strategy without producing source. Rendering is pure.
The options above are the defaults. Use `draftReadbacks(current, runTodoHost)`
for the combined trace, drafts and source. The generated module takes its
subject type from the selected fixture's `.cases`.
Register each caller once. The same factory supplies the existing flow with
a host and generated cases with typed clients. Both open fresh stores.

```ts
import { defineFixture } from "@foxworth/boundary/devtools";
import { createTodoHost } from "./host";

export const current = defineFixture(async ({ tap, caller }) => {
  const host = await createTodoHost(undefined, { tap });
  return {
    subject: host,
    callers: {
      screen: caller(host.screenBinding, host.screenContext),
      agent: caller(host.agentBinding, host.agentContext),
    },
  };
});
```

For a contextless Binding use `caller(binding)`. The generated calls pass
the input if required, then spread the caller's typed context arguments.

The [Todo factory](../../../apps/typescript/todo-multisurface/fixture.ts) also accepts
replacement stores. [Folio](../../../apps/typescript/document-workspace/dev/fixture.ts)
registers directory removal and journal closure with `defer`. Cleanup runs in
reverse order even if construction or the exercise throws. The app chooses
the data, permissions, storage and cleanup actions.

Only the [example CLI](./cli.ts) chooses where to write. If the file has
drifted, compare the printed draft with the checked-in module and review
the diff before replacing it. Keep expectations in a separate file.

Previously a developer wrote the mutation, second caller's read, record
lookup, and assertions by hand. See the original [completion rule](../../../apps/typescript/todo-multisurface/completion.behavior.ts)
and [save rule](../../../apps/typescript/document-workspace/dev/behaviors.ts).
Now the [generated Todo module](../../../apps/typescript/todo-multisurface/readbacks.generated.ts)
and [generated Folio module](../../../apps/typescript/document-workspace/dev/readbacks.generated.ts)
supply the calls and compare matching required scalar fields. For lists the
draft looks for a row by the returned ID. Add an independent check in the app.

```ts
import { check } from "@foxworth/boundary/devtools";
import { readbacks } from "./readbacks.generated";
import { current } from "./devtools";

const complete = readbacks["agent.complete.screen.list"].expect({
  completedAsRequested: ({ input, seen }) => seen?.id === input.id && seen.completed,
});
const result = await check(current.cases, complete);
```

The [Todo rules](../../../apps/typescript/todo-multisurface/readback-rules.ts)
use the optional second argument of `.expect` to complete an item and confirm
its state before reopening it. Clearing returns a count and listing returns
rows, so there is no `.suggested` rule. The fixture author checks the removed
count and empty list. The [Folio rules](../../../apps/typescript/document-workspace/dev/readback-rules.ts)
check the submitted ID, body, title and next revision. Checks return named
booleans. Adding checks preserves the generated comparisons.

## What the two apps taught us

The [controls](../../../../tests/typescript/sample-controls.test.ts) deliberately
make the reply and the reader agree on the wrong item or the wrong text.
The original samples hid both faults, even with the application checks enabled.
The same predicates detect them with the new samples.

| Fault in a fresh store | Agreement alone | With application rule |
| --- | --- | --- |
| Todo acknowledges completion and loses the update | Caught | Caught |
| Todo returns the same open item it kept | Missed | Caught |
| Todo always completes the first item | Missed | Caught |
| Folio returns the edit and stores the old body | Caught | Caught |
| Folio returns and stores the old body | Missed | Caught |
| Folio swaps title and body | Missed | Caught |

**How input selection works.** The generator exposes each choice as
`draft.sample.source` on the plan. Preparation happens inside the disposable fixture when
the test runs. An optional setup function receives the same selected input.

- `listed-id` reads an available ID for a single-key mutation. Todo uses the
  second row when available, falls back to the first and stops before writing
  on an empty baseline. The candidate looks up the same starting row even
  when the list order changes. Reopen completes and verifies that target first.
- `current-revision` uses the reader's revision for the matching ID and
  reads the same ID after saving. Folio's ID comes from a contract literal.
  The generator replaces duplicate string placeholders with distinct values
  when the whole input still validates. This exposed the field swap.
- `schema` uses a contract sample without a preparatory read. `none` means
  the operation takes no input. A count and a list still need a human rule.

Comparison holds the prepared JSON in memory only. If the selected row,
document state or proposed edit differs, the candidate skips setup and the
write. Inspect `after.reason` for `input-mismatch` on an inconclusive result.
Custom `run` rules are responsible for their own input selection.

These conventions cover one example per pair. They assume shared visibility
and the usual meaning of ID and revision. The Binding still
checks the actual call. Review schema literals, authorization, transformations
and setup before using the draft. Keep tests for additional rows, conflicts
and human review. A proposal has no direct write to replay.

The [regression suite](../../../../tests/typescript/generated-behaviors.test.ts)
checks source drift, missing observations and the six substitutions. The
[fixture tests](../../../../tests/typescript/devtools-fixtures.test.ts) also
exercise cleanup failures, a non-default ID and a later revision.

## Use it in a tool

From the [Todo app](../../../apps/typescript/todo-multisurface/devtools.ts),
using the [existing flow](../../../apps/typescript/todo-multisurface/run.ts)
and the [application rule](../../../apps/typescript/todo-multisurface/completion.behavior.ts):

```ts
import { observe, check, compare } from "@foxworth/boundary/devtools";
import { current, lostWrite } from "./devtools";
import { completion } from "./completion.behavior";
import { runTodoHost } from "./run";

const trace = await observe(current, runTodoHost);
const suggestions = trace.readbacks.filter(pair => !pair.observed);
const result = await check(current, completion);
const comparison = await compare(current, lostWrite, completion);
```

An editor can show the suggestions next to an interaction. A test can assert
`result.verdict === "pass"`. A review tool can display the expected and actual
values from each side. The [CLI](../../../apps/typescript/todo-multisurface/dev-cli.ts)
is one client. No client needs to parse terminal output.

## What changed for the developer

Previously, running the Todo flow checked the value returned to the agent. It
never asked the screen to read that item after completion. A store could return
a completed item without saving the update. Generated handler checks also
accepted that store. The demo checks each alias on a fresh fixture, so
clearing the list cannot hide the completion path. The report separates
returns, denials and declared errors.

Now the developer supplies one fixture factory. It creates an isolated host,
attaches the supplied tap to both bindings and gives each implementation a
version. The tool discovers that the agent changes `todos` and the screen can
read it. It flags the missing read before the next overlapping write. A read
can be present and still be wrong. The application owns the expectation.

The retained rule creates a new item, completes it through the agent and reads
it through the screen. It shares only the three checks with the report. The
candidate acknowledges the right item but the screen sees it still open.
Changing the store leaves the rule untouched.

## Show the same result in a UI

The [standalone report](../../../apps/typescript/todo-multisurface/dev-report.ts)
calls the library directly. Switch between stores and expand the result to
inspect each recorded run. Regenerate it from the workspace root with

```sh
node --import tsx examples/apps/typescript/todo-multisurface/dev-report.ts > /tmp/todo-report.html
```

## Try the CLI

Run from the workspace root.

```sh
just todo-dev                         # demonstrate both stores, including the expected regression
just todo-dev discover                # inspect the existing flow
just todo-dev check                   # check the current store, exit 0 on pass
just todo-dev check lost-write        # deliberately fail, exit 1
just todo-dev demo current json       # emit the comparison as JSON
```

## Limits

- Use fresh disposable stores for every run. Generated probes can write or clear
  data. Supply an optional `dispose` for allocated resources. Exceptions propagate
  after cleanup. No production requests are captured or replayed.
- Discovery assumes a sequential local flow, distinct tapped bindings from one
  installation and truthful declared footprints. It looks for direct reads by
  another caller. It cannot identify the item read, infer business intent or
  detect every missing tap. Loss, excluded facts or an empty trace suppress
  suggestions. Counts describe one exercise.
- Each run owns its telemetry aggregator. Only explicit rule evidence is
  included alongside payload-free telemetry. Choose safe evidence. Declared
  realization versions identify fixtures, not source bytes.
- Comparison requires a passing baseline, matching program and caller
  projections, and the same expectation. A pass covers that case alone.
  Changing the rule is a separate review decision. Nothing is promoted.

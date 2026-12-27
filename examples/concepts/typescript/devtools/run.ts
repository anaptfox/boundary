import {
  check, compare, type Behavior, type BehaviorResult, type OpenFixture,
} from "@foxworth/boundary/devtools";
import { current as todos, lostWrite } from "../../../apps/typescript/todo-multisurface/devtools";
import { consistentLie as noop, firstOnly } from "../../../apps/typescript/todo-multisurface/lying-store";
import { readbacks as todoTests } from "../../../apps/typescript/todo-multisurface/readbacks.generated";
import { rules as todoRules } from "../../../apps/typescript/todo-multisurface/readback-rules";
import { current as documents, staleBody } from "../../../apps/typescript/document-workspace/dev/fixture";
import { consistentLie as ignored, swapped } from "../../../apps/typescript/document-workspace/dev/lying-store";
import { readbacks as folioTests } from "../../../apps/typescript/document-workspace/dev/readbacks.generated";
import { rules as folioRules } from "../../../apps/typescript/document-workspace/dev/readback-rules";

function failed(result: BehaviorResult) {
  return Object.entries(result.evidence.actual ?? {}).filter(([, ok]) => ok === false).map(([key]) => key);
}

async function suite<T>(
  current: OpenFixture<T>,
  tests: Record<string, { suggested?: Behavior<T> }>,
  rules: Behavior<T>[],
  primary: string,
  controls: Record<string, OpenFixture<T>>,
) {
  const results = [];
  for (const [id, test] of Object.entries(tests)) {
    const rule = rules.find(r => r.id === id);
    if (!rule) throw new Error("Missing application rule for " + id);
    const agreement = test.suggested && await check(current, test.suggested);
    const checked = await check(current, rule);
    results.push({
      id, generated: agreement?.verdict ?? "needs expectation", reviewed: checked.verdict,
      failed: failed(checked), calls: checked.trace.calls.map(c => c.interaction),
    });
  }
  const suggestion = tests[primary]?.suggested;
  const rule = rules.find(r => r.id === primary);
  if (!rule || !suggestion) throw new Error("Missing comparison case " + primary);
  const comparisons = [];
  for (const [store, candidate] of Object.entries(controls)) {
    const agreement = await compare(current, candidate, suggestion);
    const checked = await compare(current, candidate, rule);
    comparisons.push({
      id: primary, store, generated: agreement.verdict, reviewed: checked.verdict,
      failed: failed(checked.after),
    });
  }
  return { results, comparisons };
}

export const run = {
  todo: (demo: boolean) => suite(todos.cases, todoTests, todoRules, "agent.complete.screen.list",
    demo ? { lostWrite: lostWrite.cases, noOp: noop.cases, firstOnly: firstOnly.cases } : {}),
  folio: (demo: boolean) => suite(documents.cases, folioTests, folioRules, "editor.save.reader.get",
    demo ? { staleBody: staleBody.cases, ignoredEdit: ignored.cases, swapped: swapped.cases } : {}),
};

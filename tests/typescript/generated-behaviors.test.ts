import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { compare, draftReadbacks, planReadbacks, readbackTest, renderReadbacks } from "@foxworth/boundary/devtools";
import { apps } from "../../examples/concepts/typescript/devtools/generate";
import { run } from "../../examples/concepts/typescript/devtools/run";
import { current, todoFixture } from "../../examples/apps/typescript/todo-multisurface/fixture";
import { createTodoStore } from "../../examples/apps/typescript/todo-multisurface/store";
import { rules as todo } from "../../examples/apps/typescript/todo-multisurface/readback-rules";
import { rules as folio } from "../../examples/apps/typescript/document-workspace/dev/readback-rules";
import { runTodoHost } from "../../examples/apps/typescript/todo-multisurface/run";
import { current as documents } from "../../examples/apps/typescript/document-workspace/dev/fixture";
import { reviewOnly } from "../../examples/apps/typescript/document-workspace/dev/behaviors";

describe("generated cross-caller behaviors", () => {
  it("reproduces the typed modules from declared schemas without copying observed payloads", async () => {
    for (const app of Object.values(apps)) {
      const { source, drafts } = await app.draft();
      expect(source).toBe(await readFile(app.file, "utf8"));
      expect(source).not.toMatch(/Ship the fixture|Ship Boundary|agent-7|Revision probe|Changed paragraph|alice|bob/);
      expect(drafts.every(draft => !draft.pair.observed)).toBe(true);
    }
  });

  it("renders caller-selected imports from a portable plan without another exercise", async () => {
    const plan = await planReadbacks(current, runTodoHost);
    expect(plan.drafts[0]?.sample).toEqual({ source: "listed-id" });
    expect(plan.drafts[0]).not.toHaveProperty("source");
    const source = renderReadbacks(JSON.parse(JSON.stringify(plan)), {
      fixtureModule: "../workbench.js", fixtureExport: "sandbox",
    });
    expect(source).toContain('import type { sandbox as fixture } from "../workbench.js"');
    expect(() => renderReadbacks(plan, { fixtureExport: "invalid-name" })).toThrow("simple caller");
    expect(renderReadbacks(plan)).toBe(await readFile(apps.todo.file, "utf8"));
  });

  it("reuses the baseline target when candidate rows are reordered", async () => {
    const writes: number[] = [];
    const reversed = todoFixture("reversed", () => {
      const store = createTodoStore();
      return { ...store, list: () => [...store.list()].reverse(),
        complete(id) { writes.push(id); return store.complete(1); } };
    });
    const result = await compare(current.cases, reversed.cases, todo[0]!);
    expect(writes).toEqual([2]);
    expect(result.verdict).toBe("regression");
    expect(JSON.stringify(result)).not.toMatch(/Teach Boundary|Ship Boundary/);
  });

  it("withholds the candidate mutation and setup when the selected row differs", async () => {
    const different = todoFixture("different", () => createTodoStore([{ id: 2, title: "other", completed: false }]));
    for (const rule of todo.filter(rule => !rule.id.includes("clear"))) {
      const result = await compare(current.cases, different.cases, rule);
      expect(result).toMatchObject({ verdict: "inconclusive", after: { reason: "input-mismatch" } });
      expect(result.after.trace.calls.map(call => call.interaction)).toEqual(["todos.list"]);
    }
  });

  it("stops before the candidate save if the starting revision has changed", async () => {
    const result = await compare(documents.cases, async tap => {
      const fixture = await documents.cases(tap);
      const { editor } = fixture.subject;
      try {
        await editor.direct.save({ id: "doc-1", expectedRevision: 1, title: "earlier", body: "edit" }, ...editor.contextArgs);
        return fixture;
      } catch (error) {
        await fixture.dispose?.();
        throw error;
      }
    }, folio[0]!);
    expect(result).toMatchObject({ verdict: "inconclusive", after: { reason: "input-mismatch" } });
    expect(result.after.trace.calls.map(call => call.interaction)).toEqual(["documents.save", "documents.get"]);
    expect(JSON.stringify(result)).not.toContain("earlier");
  });

  it("deduplicates repeated gaps, skips an observed read and leaves count versus rows open", async () => {
    const { drafts } = await draftReadbacks(current, async ({ screenCaller, screenContext }) => {
      const screen = screenCaller.direct;
      await screen.complete({ id: 1 }, screenContext);
      await screen.complete({ id: 2 }, screenContext);
    });
    expect(drafts.map(d => d.id)).toEqual(["screen.complete.agent.list"]);
    const todo = await apps.todo.draft();
    expect(todo.drafts.map(d => [d.id, d.fields])).toEqual([
      ["agent.complete.screen.list", ["completed", "id", "title"]],
      ["screen.clear.agent.list", []],
      ["screen.complete.agent.list", ["completed", "id", "title"]],
      ["screen.reopen.agent.list", ["completed", "id", "title"]],
    ]);
  });

  it("refuses truncated traces and does not turn a proposal into a direct write", async () => {
    await expect(draftReadbacks(current, runTodoHost, { capacity: 1 })).rejects.toThrow("incomplete");
    expect(await draftReadbacks(documents, reviewOnly.run)).toMatchObject({ drafts: [], source: "" });
  });

  it("requires a separate assertion and prevents overriding a generated check", () => {
    const test = readbackTest("sample", async () => 1, { equal: value => value === 1 });
    expect(() => test.expect({})).toThrow("independent expectation");
    expect(() => test.expect({ equal: () => true })).toThrow("cannot replace");
  });

  it("runs all five application rules and distinguishes disagreement from a consistently wrong result", async () => {
    const todo = await run.todo(true);
    const folio = await run.folio(true);
    const results = [...todo.results, ...folio.results];
    expect(results).toHaveLength(5);
    expect(results.every(r => r.reviewed === "pass")).toBe(true);
    expect(results.filter(r => r.generated === "pass")).toHaveLength(4);
    expect(results.find(r => r.id.includes("clear"))?.generated).toBe("needs expectation");
    expect(results.find(r => r.id.includes("reopen"))?.calls).toEqual(["todos.list", "todos.complete", "todos.list", "todos.reopen", "todos.list"]);
    expect([...todo.comparisons, ...folio.comparisons]).toMatchObject([
      { store: "lostWrite", generated: "regression", reviewed: "regression", failed: ["completed", "completedAsRequested"] },
      { store: "noOp", generated: "pass", reviewed: "regression", failed: ["completedAsRequested"] },
      { store: "firstOnly", generated: "pass", reviewed: "regression", failed: ["completedAsRequested"] },
      { store: "staleBody", generated: "regression", reviewed: "regression", failed: ["body", "savedBody"] },
      { store: "ignoredEdit", generated: "pass", reviewed: "regression", failed: ["savedBody"] },
      { store: "swapped", generated: "pass", reviewed: "regression", failed: ["savedBody", "savedTitle"] },
    ]);
  });
});

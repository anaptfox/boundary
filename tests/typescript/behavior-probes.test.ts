import { describe, expect, it } from "vitest";
import { check, planReadbacks, testApp } from "@foxworth/boundary/devtools";
import { probes } from "../../examples/concepts/typescript/devtools/probes";
import { current, todoFixture } from "../../examples/apps/typescript/todo-multisurface/fixture";
import { createTodoStore } from "../../examples/apps/typescript/todo-multisurface/store";
import type { TodoHost } from "../../examples/apps/typescript/todo-multisurface/host";
import { runTodoHost } from "../../examples/apps/typescript/todo-multisurface/run";
import { current as folio } from "../../examples/apps/typescript/document-workspace/dev/fixture";
import { edit, reviewOnly, visibleSave } from "../../examples/apps/typescript/document-workspace/dev/behaviors";

import { swapped } from "../../examples/apps/typescript/document-workspace/dev/lying-store";
import { rules } from "../../examples/apps/typescript/todo-multisurface/readback-rules";

const complete = (host: TodoHost) => host.agentCaller.direct.complete({ id: 1 }, host.agentContext);

describe("fixture-driven behavior probes", () => {
  it("separates agreement, inferred relationships, alternatives and baseline differences on both apps", async () => {
    const todo = await probes.todo();
    const docs = await probes.folio();
    const stores = [...todo, ...docs];
    const outcome = stores.map(({ store, observations, comparisons }) => {
      const hints = observations.issues.filter(issue => !issue.id.includes("reopen"));
      const changed = comparisons.cases.filter(row => row.status === "different");
      return [store, hints[0]?.reason, changed.some(row => row.sample.status === "different"), changed.length > 0];
    });
    expect(outcome).toEqual([
      ["current", undefined, false, false],
      ["lostWrite", "reply-disagrees", true, true],
      ["noOp", "no-transition", true, true],
      ["firstOnly", "check-input", true, true],
      ["lastOnly", "check-input", false, true],
      ["current", undefined, false, false],
      ["staleBody", "reply-disagrees", true, true],
      ["ignoredEdit", "check-input", true, true],
      ["swapped", "check-input", true, true],
      ["truncated", "check-input", false, true],
    ]);
    expect(todo[0].observations.cases).toMatchObject([
      { sample: { changed: ["completed"], repeat: { changed: [] } }, variations: [{ field: "id", affected: ["completed"], follows: true }] },
      { sample: { changed: ["membership"], disagreements: null }, variations: [] },
      { sample: { changed: ["completed"] } },
      { sample: { changed: ["membership"], repeat: { reason: "declared-error", code: "duplicateTitle" } } },
      { reason: "no-transition", variations: [{ follows: false }] },
    ]);
    expect(docs[0].observations.cases).toMatchObject([{ sample: { repeat: { changed: ["revision"] } }, variations: [
      { field: "body", affected: ["body"], follows: true }, { field: "title", affected: ["title"], follows: true },
    ] }]);
    expect(docs[3].observations.cases[0]).toMatchObject({ variations: [
      { field: "body", affected: ["title"], follows: false }, { field: "title", affected: ["body"], follows: false },
    ] });
    expect(JSON.stringify(stores)).not.toMatch(/Teach Boundary|sample title|sample body|doc-1|agent-7|Launch brief|alice|bob/);
  }, 20000);

  it("compares matched rows despite reordering and skips writes on mismatched initial state", async () => {
    let writes = 0;
    const reversed = todoFixture("reordered", () => {
      const store = createTodoStore();
      return { ...store, list: () => [...store.list()].reverse() };
    });
    const different = todoFixture("different", () => {
      const store = createTodoStore([{ id: 2, title: "Teach Boundary", completed: false }]);
      return { ...store, complete(id) { writes++; return store.complete(id); }, clear() { writes++; return store.clear(); } };
    });
    const run = (candidate: typeof current) => testApp(current, runTodoHost).compare(candidate);
    expect((await run(reversed)).cases.map(row => row.status)).toEqual(["same", "same", "same", "same", "inconclusive"]);
    expect((await run(different)).cases.every(row => row.status === "inconclusive" && row.reason === "state-mismatch")).toBe(true);
    expect(writes).toBe(0);
  });

  it("never runs the candidate when the baseline cannot reproduce the same effect", async () => {
    let runs = 0;
    const unstable = todoFixture("unstable", () => {
      const store = createTodoStore();
      return { ...store, complete: ++runs % 2 ? store.get : store.complete };
    });
    const candidate = { cases: async () => { throw new Error("unexpected candidate write"); } };
    const result = await testApp(unstable, complete).compare(candidate);
    expect(result.cases).toMatchObject([{ status: "inconclusive", reason: "unstable-baseline" }]);
  });

  it("rejects different callers before mutation and never turns requests into writes", async () => {
    const differences = await testApp(folio, edit).compare(current);
    expect(differences.cases).toMatchObject([{ status: "inconclusive", reason: "contract-mismatch" }]);
    expect(await testApp(folio, reviewOnly.run).probe()).toMatchObject({ status: "no-evidence", cases: [] });
  });

  it("skips alternatives if there is only one row", async () => {
    const fixture = todoFixture("one", () => createTodoStore([{ id: 1, title: "one", completed: false }]));
    const result = await testApp(fixture, complete).probe();
    expect(result.cases).toMatchObject([{ sample: { changed: ["completed"] }, variations: [] }]);
  });

  it("still checks an observed save once while generation only fills gaps", async () => {
    const exercise = async (host: Parameters<typeof edit>[0]) => {
      if (!("run" in visibleSave)) throw new Error("Expected the save workflow");
      await visibleSave.run(host);
      await visibleSave.run(host);
    };
    expect((await planReadbacks(folio, exercise)).drafts).toEqual([]);
    const result = await testApp(folio, exercise).compare(swapped);
    expect(result.coverage).toMatchObject({ planned: 1, measured: 1 });
    expect(result.cases).toMatchObject([{ status: "different", variations: [{ field: "body" }, { field: "title" }] }]);
    expect(result.issues).toHaveLength(1);
  });

  it("distinguishes a changed reply from a changed read and requires both to be stable", async () => {
    let serial = 0;
    function wrongReply(alternate: boolean) {
      return todoFixture("reply", () => {
        const store = createTodoStore();
        const wrong = !alternate || ++serial % 2 === 0;
        return { ...store, complete(id) {
          const reply = store.complete(id);
          return wrong && reply ? { ...reply, completed: false } : reply;
        } };
      });
    }
    const report = await testApp(current, complete).compare(wrongReply(false));
    expect(report.cases).toMatchObject([{ status: "different", reason: "reply-changed",
      sample: { difference: { reply: ["completed"], read: [] } } }]);
    const unstable = await testApp(wrongReply(true), complete).compare(current);
    expect(unstable.issues[0].reason).toBe("unstable-baseline");
  });

  it("identifies untested transitions and exposes a broken reopen from a completed seed", async () => {
    const broken = todoFixture("broken", () => {
      const store = createTodoStore();
      return { ...store, reopen: store.get };
    });
    const reopen = (host: TodoHost) => host.screenCaller.direct.reopen({ id: 1 }, host.screenContext);
    for (const candidate of [broken, current]) {
      const untested = await testApp(current, reopen).compare(candidate);
      expect(untested).toMatchObject({ status: "no-evidence", cases: [{ status: "inconclusive", reason: "no-transition" }] });
    }
    const ready = (ignore: boolean) => todoFixture("ready", () => {
      const store = createTodoStore();
      store.complete(2);
      return ignore ? { ...store, reopen: store.get } : store;
    });
    const comparison = await testApp(ready(false), reopen).compare(ready(true));
    expect(comparison.cases[0].status).toBe("different");
    const rule = rules.find(r => r.id.includes("reopen"))!;
    expect((await check(broken.cases, rule)).verdict).toBe("fail");
    expect((await check(current.cases, rule)).verdict).toBe("pass");
  });

  it("keeps successful evidence and reports application errors without leaking inputs", async () => {
    const missing = todoFixture("missing", () => ({ ...createTodoStore(), complete: () => undefined }));
    const report = await testApp(current, runTodoHost).compare(missing);
    expect(report.cases[0].sample).toMatchObject({ reason: "declared-error", code: "notFound", certainty: "completed" });
    expect(report.cases[1].status).toBe("same");
    expect(JSON.stringify(report)).not.toMatch(/details|Teach Boundary|actorId/);
    let writes = 0;
    const faulty = todoFixture("faulty", () => ({ ...createTodoStore(), complete() {
      writes++;
      throw new Error("private diagnostic");
    } }));
    const fault = await testApp(current, complete).compare(faulty);
    expect(fault.cases[0].sample).toMatchObject({ reason: "fault", certainty: "unknown" });
    expect(JSON.stringify(fault)).not.toContain("private diagnostic");
    expect(writes).toBe(1);
    await expect(testApp(current, complete).compare({ cases: async () => {
      throw new Error("failed setup");
    } })).rejects.toThrow("failed setup");
  });
});

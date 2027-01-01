import { expect, it } from "vitest";
import { testApp } from "@foxworth/boundary/devtools";
import { todos, folio } from "../../examples/concepts/typescript/agent-dx/apps";
import { current, todoFixture } from "../../examples/apps/typescript/todo-multisurface/fixture";
import { createTodoStore } from "../../examples/apps/typescript/todo-multisurface/store";
import { runTodoHost } from "../../examples/apps/typescript/todo-multisurface/run";
import { firstOnly } from "../../examples/apps/typescript/todo-multisurface/lying-store";
import { current as documents } from "../../examples/apps/typescript/document-workspace/dev/fixture";
import { swapped } from "../../examples/apps/typescript/document-workspace/dev/lying-store";

it("Todo before and after produce the same screen state", async () => {
  const fixture = await current.cases(() => {});
  const before = await (async () => {
    try {
      const { screen, agent } = fixture.subject;
      const todo = await screen.direct.create({ title: "Ship it" }, ...screen.contextArgs);
      await agent.direct.complete({ id: todo.id }, ...agent.contextArgs);
      return await screen.direct.list(...screen.contextArgs);
    } finally {
      await fixture.dispose?.();
    }
  })();

  const after = await todos.run(async ({ screen, agent }) => {
    const todo = await screen.create({ title: "Ship it" });
    await agent.complete({ id: todo.id });
    return screen.list();
  });
  expect(after).toEqual(before);
  expect(after.at(-1)).toMatchObject({ title: "Ship it", completed: true });
  expect(await todos.run(({ screen }) => screen.list())).toHaveLength(2);
});

it("Folio before and after produce the same saved document", async () => {
  const key = { id: "doc-1" } as const;
  const changes = { ...key, title: "Timeline", body: "Friday" };
  const fixture = await documents.cases(() => {});
  const before = await (async () => {
    try {
      const { editor, reader } = fixture.subject;
      const doc = await reader.direct.get(key, ...reader.contextArgs);
      await editor.direct.save({ ...changes, expectedRevision: doc.revision }, ...editor.contextArgs);
      return await reader.direct.get(key, ...reader.contextArgs);
    } finally {
      await fixture.dispose?.();
    }
  })();

  const after = await folio.run(async ({ editor, reader }) => {
    const doc = await reader.get(key);
    await editor.save({ ...changes, expectedRevision: doc.revision });
    return reader.get(key);
  });
  expect(after).toEqual(before);
  expect(after).toEqual({ ...changes, revision: 2 });
});

it("binds only direct actions and rejects extra contexts", async () => {
  await todos.run(async ({ agent }) => {
    // @ts-expect-error A caller cannot supply a second actor.
    expect(() => agent.list({ kind: "screen" })).toThrow("argument count");
    // @ts-expect-error Only the screen can clear.
    expect(agent.clear).toBeUndefined();
  });
  await folio.run(async ({ reader, editor }) => {
    // @ts-expect-error The reader cannot save.
    expect(reader.save).toBeUndefined();
    // @ts-expect-error Publication requires review.
    expect(editor.publish).toBeUndefined();
  });
});

it("gives a coding agent scoped field evidence and a fresh, isolated rerun", async () => {
  let clears = 0;
  const counted = todoFixture("counted", () => {
    const store = createTodoStore();
    return { ...store, clear() { clears++; return store.clear(); } };
  });
  const app = testApp(counted, runTodoHost);
  const actions = await app.describe();
  expect(clears).toBe(0);
  expect(actions.filter(a => a.caller === "agent").map(a => a.alias).sort()).toEqual(["complete", "list", "reopen"]);
  expect(actions.every(a => !("input" in a))).toBe(true);
  const report = await app.compare(firstOnly);
  const id = "agent.complete.screen.list";
  expect(report.coverage).toMatchObject({ planned: 5, calls: 7 });
  const count = clears;
  expect(count).toBeGreaterThan(0);
  const replay = await report.rerun(id);
  expect(replay).toEqual(report.cases.find(row => row.id === id));
  expect(replay).toMatchObject({
    status: "different", sample: { difference: { read: ["completed"] }, inputMismatches: ["id"] },
    variations: [{ field: "id", affected: [], follows: false }],
  });
  await expect(report.rerun("not-a-case")).rejects.toThrow("Unknown behavior case");
  expect(clears).toBe(count);
  const doc = await folio.compare(swapped);
  expect(await doc.rerun(doc.cases[0].id)).toEqual(doc.cases[0]);
  expect(doc.cases).toMatchObject([{
    status: "different", sample: { inputMismatches: ["body", "title"] },
    variations: [{ field: "body", affected: ["title"] }, { field: "title", affected: ["body"] }],
  }]);
  expect(JSON.stringify([report, doc])).not.toMatch(/sample body|doc-1|Ship Boundary|alice|agent-7/);
});

it("provides typed discovery and reports an empty plan without implying success", async () => {
  expect(await folio.describe("documents.save")).toMatchObject([{ caller: "editor", input: {
    required: expect.arrayContaining(["expectedRevision"]),
  } }]);
  const report = await folio.probe();
  expect(await report.rerun(report.cases[0].id)).toEqual(report.cases[0]);
  const readOnly = testApp(current, host => host.screenCaller.direct.list(host.screenContext));
  expect(await readOnly.probe()).toMatchObject({ status: "no-evidence", coverage: { planned: 0 }, cases: [] });
});

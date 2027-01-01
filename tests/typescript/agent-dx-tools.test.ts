import { expect, it, vi } from "vitest";
import { folioTools } from "../../examples/concepts/typescript/agent-dx/folio";
import { SqliteJournal } from "../../examples/apps/typescript/document-workspace/lib/publish-journal";
import { toolsFor } from "../../examples/concepts/typescript/agent-dx/tools";
import { current as todo, todoFixture } from "../../examples/apps/typescript/todo-multisurface/fixture";
import { createTodoStore } from "../../examples/apps/typescript/todo-multisurface/store";
import { current as folio, folioFixture } from "../../examples/apps/typescript/document-workspace/dev/fixture";
import { editor, reader } from "../../examples/apps/typescript/document-workspace/dev/behaviors";

it("gives a Todo agent its own three calls and confirms the result through the screen", async () => {
  const fixture = await todo(() => {});
  try {
    const { agentBinding, agentContext, screenCaller, screenContext } = fixture.subject;
    const tools = toolsFor(agentBinding, agentContext);
    expect(tools.list().map(t => t.name)).toEqual(["complete", "list", "reopen"]);
    expect(tools.list()[0]).not.toHaveProperty("inputSchema");
    expect(tools.describe("complete")).toMatchObject({ mode: "direct", inputSchema: { required: ["id"] } });
    expect(tools.describe("clear")).toBeUndefined();
    expect(await tools.invoke("clear")).toEqual({ kind: "unavailable", certainty: "not-started" });
    expect(await tools.invoke("list", { actorId: "ada" })).toMatchObject({ kind: "invalid" });
    expect(await tools.invoke("list", new Date())).toMatchObject({ kind: "invalid" });
    expect(await tools.invoke("list", {})).toMatchObject({ kind: "ok", value: [{ id: 1 }, { id: 2 }] });
    expect(await tools.invoke("complete", { id: 2, actorId: "ada" })).toMatchObject({ kind: "invalid" });
    expect(await tools.invoke("complete", { id: 2 })).toMatchObject({ kind: "ok", value: { completed: true } });
    expect(await screenCaller.direct.list(screenContext)).toMatchObject([{ completed: false }, { completed: true }]);
    expect(await toolsFor(agentBinding, screenContext).invoke("list")).toEqual({ kind: "denied", certainty: "not-started" });
  } finally {
    await fixture.dispose?.();
  }
});

it("returns unknown without retrying or forwarding internal exception text after a write", async () => {
  let calls = 0;
  const open = todoFixture("broken", () => {
    const store = createTodoStore();
    return { ...store, complete(id) {
      calls++;
      store.complete(id);
      throw new Error("Internal storage failure");
    } };
  });
  const fixture = await open(() => {});
  try {
    const { agentBinding, agentContext, store } = fixture.subject;
    const outcome = await toolsFor(agentBinding, agentContext).invoke("complete", { id: 1 });
    expect(outcome).toEqual({ kind: "fault", certainty: "unknown" });
    expect(calls).toBe(1);
    expect(store.get(1)?.completed).toBe(true);
  } finally {
    await fixture.dispose?.();
  }
});

const key = { id: "doc-1" } as const;
const draft = { ...key, title: "A title", body: "A revision", expectedRevision: 1 };
const publish = { ...key, expectedRevision: 1 };

it("limits the Folio model to drafts, reads and publication requests", async () => {
  const fixture = await folio(() => {});
  try {
    const { binding, readBinding } = fixture.subject;
    const author = await folioTools(binding);
    const viewer = toolsFor(readBinding, reader);
    expect(viewer.list().map(t => t.name)).toEqual(["get", "publicationStatus"]);
    expect(await viewer.invoke("save", draft)).toMatchObject({ kind: "unavailable" });
    expect(await toolsFor(binding, reader).invoke("save", draft)).toMatchObject({ kind: "denied" });
    expect(author.list().map(t => t.name)).toEqual(["get", "publicationStatus", "publish", "draft"]);
    expect(author.describe("save")).toBeUndefined();
    expect(author.describe("draft")).toMatchObject({ inputSchema: { required: expect.arrayContaining(["expectedRevision"]) } });
    for (const name of ["save", "approve", "apply"]) {
      expect(await author.invoke(name, draft)).toMatchObject({ kind: "unavailable" });
    }
    expect(await author.invoke("draft", { ...draft, assistantMaySave: true })).toMatchObject({ kind: "invalid" });
    expect(await author.invoke("draft", draft)).toEqual({
      kind: "drafted", certainty: "not-started", draft: { id: expect.any(String), expectedRevision: 1 },
    });
    expect(await viewer.invoke("get", key)).toMatchObject({ kind: "ok", value: { revision: 1 } });
    expect(author.describe("publish")).toMatchObject({ mode: "request" });
    expect(await author.invoke("publish", { ...publish, mode: "direct" })).toMatchObject({ kind: "invalid" });
    const a = await author.invoke("publish", publish);
    const b = await author.invoke("publish", publish);
    if (!("reference" in a) || !("reference" in b)) throw new Error("Missing publication references");
    expect(a).toEqual({ kind: "requested", certainty: "not-started",
      reference: { id: expect.any(String), digest: expect.stringMatching(/^sha256:/) } });
    expect(a.reference.id).not.toEqual(b.reference.id);
    const status = await readBinding.connect().direct.publicationStatus(key, reader);
    expect(status.published).toBeNull();
    expect(status.proposals).toHaveLength(2);
    for (const { reference } of [a, b]) {
      expect(status.proposals).toContainEqual(expect.objectContaining({ ...reference, state: "needs-review", revision: 1 }));
    }
  } finally {
    await fixture.dispose?.();
  }
});

it("requires a fresh approval for an edit after a conflicting save", async () => {
  const fixture = await folio(() => {});
  try {
    const { binding, readBinding } = fixture.subject;
    const human = binding.connect().direct;
    const viewer = readBinding.connect().direct;
    const review = vi.fn(async () => "Keep as draft" as "Apply" | "Keep as draft")
      .mockImplementationOnce(async () => {
        await human.save({ ...draft, body: "Someone else's edit." }, editor);
        return "Apply";
      });
    const author = await folioTools(binding, review);
    expect(await author.invoke("draft", draft)).toMatchObject({
      kind: "declared-error", code: "conflict", hint: expect.stringContaining("new draft"),
    });
    const revised = { ...draft, expectedRevision: 2, body: "Someone else's edit. A revision" };
    expect(await author.invoke("draft", revised)).toMatchObject({ kind: "denied" });
    expect(await viewer.get(key, reader)).toMatchObject({ revision: 2, body: "Someone else's edit." });
    review.mockResolvedValueOnce("Apply");
    expect(await author.invoke("draft", revised)).toMatchObject({ kind: "ok", value: { revision: 3 } });
    expect(review).toHaveBeenCalledTimes(3);
    expect(review).toHaveBeenLastCalledWith(expect.objectContaining({ body: revised.body, expectedRevision: 2 }));
    expect(await viewer.get(key, reader)).toMatchObject({ revision: 3, body: revised.body });
  } finally {
    await fixture.dispose?.();
  }
});

it("stops after an uncertain save and leaves the result available for inspection", async () => {
  let calls = 0;
  const open = folioFixture({ id: "folio:save:interrupted", wrap: store => ({
    ...store,
    async saveDocument(input) {
      calls++;
      await store.saveDocument(input);
      throw new Error("lost reply");
    },
  }) });
  const fixture = await open(() => {});
  try {
    const review = vi.fn(async () => "Apply" as const);
    const author = await folioTools(fixture.subject.binding, review);
    expect(await author.invoke("draft", draft)).toEqual({ kind: "fault", certainty: "unknown" });
    expect(await author.invoke("draft", draft)).toMatchObject({ kind: "denied", certainty: "not-started" });
    expect(await author.invoke("get", key)).toMatchObject({ kind: "ok", value: { revision: 2, body: draft.body } });
    expect(review).toHaveBeenCalledTimes(1);
    expect(calls).toBe(1);
  } finally {
    await fixture.dispose?.();
  }
});

it("requires a successful status read after a lost proposal reply", async () => {
  const fixture = await folio(() => {});
  const create = SqliteJournal.prototype.createProposal;
  const insert = vi.spyOn(SqliteJournal.prototype, "createProposal").mockImplementationOnce(async function (this: SqliteJournal, record) {
    await create.call(this, record);
    throw new Error("lost reply");
  });
  try {
    const author = await folioTools(fixture.subject.binding);
    expect(await author.invoke("publish", publish)).toMatchObject({ kind: "fault", hint: expect.stringContaining("publicationStatus") });
    expect(await author.invoke("publicationStatus", {})).toMatchObject({ kind: "invalid" });
    expect(await author.invoke("publish", publish)).toMatchObject({ kind: "denied" });
    expect(await author.invoke("publicationStatus", key)).toMatchObject({
      kind: "ok", value: { published: null, proposals: [{ state: "needs-review", revision: 1 }] },
    });
    expect(insert).toHaveBeenCalledTimes(1);
  } finally {
    insert.mockRestore();
    await fixture.dispose?.();
  }
});

import { describe, expect, it } from "vitest";
import { check, defineFixture, observe } from "@foxworth/boundary/devtools";
import { createTodoHost } from "../../examples/apps/typescript/todo-multisurface/host";
import { todoFixture } from "../../examples/apps/typescript/todo-multisurface/fixture";
import { createTodoStore } from "../../examples/apps/typescript/todo-multisurface/store";
import { rules as todo } from "../../examples/apps/typescript/todo-multisurface/readback-rules";
import { current } from "../../examples/apps/typescript/document-workspace/dev/fixture";
import { rules as folio } from "../../examples/apps/typescript/document-workspace/dev/readback-rules";
import { sample } from "../../packages/core/devtools/samples";
import { apps } from "../../examples/concepts/typescript/devtools/generate";

describe("one fixture for flow discovery and generated cases", () => {
  it("derives bindings from callers and unwinds either opening in reverse acquisition order", async () => {
    const events: string[] = [];
    const fixture = defineFixture(async ({ tap, defer, caller }) => {
      const host = await createTodoHost(undefined, { tap });
      defer(async () => { events.push("remove"); });
      defer(() => { events.push("close"); });
      return { subject: host, callers: { screen: caller(host.screenBinding, host.screenContext) } };
    });
    const trace = await observe(fixture, host => host.screenCaller.direct.clear(host.screenContext));
    expect(trace.calls.map(c => c.caller)).toEqual(["screen"]);
    await expect(observe(fixture.cases, async ({ screen }) => {
      const rows = await screen.direct.list(...screen.contextArgs);
      expect(rows).toHaveLength(2);
      throw new Error("exercise failed");
    })).rejects.toThrow("exercise failed");
    expect(events).toEqual(["close", "remove", "close", "remove"]);
  });

  it("finishes cleanup even if setup and a later cleanup both fail", async () => {
    const events: string[] = [];
    const open = defineFixture(async ({ defer }) => {
      defer(() => { events.push("remove"); });
      defer(() => { events.push("close"); throw new Error("close failed"); });
      throw new Error("setup failed");
    });
    await expect(open.cases(() => {})).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: "setup failed" }), expect.any(AggregateError)],
    });
    expect(events).toEqual(["close", "remove"]);
  });

  it("uses the available row, runs setup on the same ID, and keeps fixture data local", async () => {
    const one = todoFixture("one", () => createTodoStore([{ id: 98217, title: "secret row", completed: false }]));
    for (const rule of todo.filter(rule => !rule.id.includes("clear"))) {
      const result = await check(one.cases, rule);
      expect(result.verdict).toBe("pass");
      expect(JSON.stringify(result)).not.toMatch(/secret row|98217/);
    }
    const empty = todoFixture("empty", () => createTodoStore([]));
    await expect(check(empty.cases, todo[0]!)).rejects.toThrow("seeded row");
  });

  it("prepares a save against a later revision instead of assuming revision one", async () => {
    const result = await check(async tap => {
      const fixture = await current.cases(tap);
      const { editor } = fixture.subject;
      try {
        await editor.direct.save({ id: "doc-1", expectedRevision: 1, title: "secret title", body: "prior body" }, ...editor.contextArgs);
        return fixture;
      } catch (error) {
        await fixture.dispose?.();
        throw error;
      }
    }, folio[0]!);
    expect(result.verdict).toBe("pass");
    expect(result.trace.calls.map(c => c.interaction)).toEqual(["documents.save", "documents.get", "documents.save", "documents.get"]);
    expect(JSON.stringify(result)).not.toMatch(/secret title|prior body|sample title|sample body/);
  });

  it("keeps fixed values and validates distinct placeholders against the full input schema", () => {
    const constrained = {
      type: "object", required: ["id", "code", "text", "title"],
      properties: {
        id: { type: "string", const: "x" },
        code: { type: "string", enum: ["x"] },
        text: { type: "string", minLength: 1, maxLength: 1 },
        title: { type: "string", minLength: 1 },
      },
    };
    expect(sample(constrained)).toEqual({ id: "x", code: "x", text: "t", title: "sample title" });
    expect(() => sample({ type: "string", pattern: "^only-this$" })).toThrow("No valid synthetic input");
  });

  it("explains input selection to a tool without running the proposed calls during drafting", async () => {
    const { drafts, trace } = await apps.todo.draft();
    expect(drafts.map(d => d.sampleSource)).toEqual(["listed-id", "none", "listed-id", "listed-id"]);
    expect(trace.calls).toHaveLength(7);
    const documents = await apps.folio.draft();
    expect(documents.drafts[0]?.sampleSource).toBe("current-revision");
    expect(documents.trace.calls.map(c => c.interaction)).toEqual(["documents.get", "documents.save"]);
  });
});

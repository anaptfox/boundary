import { describe, expect, it } from "vitest";
import { effects, infer, learning, type Observation } from "../../packages/core/devtools/relationships";

const first = { id: 7, completed: false }, second = { id: 42, completed: false };
const done = { ...first, completed: true }, otherDone = { ...second, completed: true };
const base = { before: [first, second], input: { id: 7 }, reply: done, after: [done, second] };
const variant = { before: [second, first], input: { id: 42 }, reply: otherDone, after: [otherDone, first] };
const fields = ["completed", "id"];

describe("relationships inferred from fixture reads", () => {
  it("distinguishes a lost write from a consistent response for the wrong ID", () => {
    expect(infer({ ...base, after: base.before }, fields)).toEqual({ agreement: ["completed"], inferred: [] });
    expect(infer({ ...base, input: variant.input }, fields)).toEqual({ agreement: [], inferred: ["id"] });
    expect(infer({ ...base, after: [second] }, fields)).toEqual({ agreement: fields, inferred: ["id"] });
  });

  it("tracks changes by ID without reporting row values or order", () => {
    expect(effects(base.before, variant.before)).toEqual([]);
    expect(effects([first], [second])).toEqual(["membership"]);
    expect(effects([first, second], [])).toEqual(["membership"]);
    expect(effects([first, first], [first])).toEqual(["value"]);
    expect(learning(base, variant, "id")).toEqual({ affected: ["completed"], follows: true });
  });

  it("requires both writes to affect only their requested row", () => {
    const noop = { ...variant, reply: second, after: variant.before };
    expect(infer(noop, fields)).toEqual({ agreement: [], inferred: [] });
    for (const alternate of [noop, { ...variant, after: base.after }, { ...variant, after: [done, otherDone] }]) {
      expect(learning(base, alternate, "id").follows).toBe(false);
    }
  });

  it("keeps inferred string echoes separate when a write normalizes or swaps fields", () => {
    const before = { id: "x", title: "old", body: "old" };
    function save(body: string, title = "Title", stored = { title, body }): Observation {
      const reply = { id: "x", ...stored };
      return { input: { id: "x", title, body }, before, reply, after: reply };
    }
    const draft = save("Paragraph");
    const edit = save("Changed");
    const keys = ["body", "id", "title"];
    expect(learning(draft, edit, "body")).toEqual({ affected: ["body"], follows: true });
    const trimmed = save(" Changed ", "Title", { title: "Title", body: "Changed" });
    expect(infer(trimmed, keys)).toEqual({ agreement: [], inferred: ["body"] });
    expect(learning(draft, trimmed, "body")).toEqual({ affected: ["body"], follows: false });
    const swapped = (body: string) => save(body, "Title", { title: body, body: "Title" });
    expect(infer(swapped("Paragraph"), keys)).toEqual({ agreement: [], inferred: ["body", "title"] });
    expect(learning(swapped("Paragraph"), swapped("Changed"), "body")).toEqual({ affected: ["title"], follows: false });
    expect(learning(draft, save("Changed", "Another"), "body").follows).toBe(false);
    expect(learning(draft, { ...edit, before: draft.reply }, "body").follows).toBe(false);
  });
});

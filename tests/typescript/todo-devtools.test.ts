import { describe, expect, it, vi } from "vitest";
import { check, compare, observe, type OpenFixture } from "@foxworth/boundary/devtools";
import { completion } from "../../examples/apps/typescript/todo-multisurface/completion.behavior";
import { current, demo, discover, lostWrite, todoFixture } from "../../examples/apps/typescript/todo-multisurface/devtools";
import type { TodoHost } from "../../examples/apps/typescript/todo-multisurface/host";
import { runTodoHost } from "../../examples/apps/typescript/todo-multisurface/run";
import { createTodoStore } from "../../examples/apps/typescript/todo-multisurface/store";

describe("Todo dev tools as a library", () => {
  it("finds a missing read from the existing flow without recording the Todo payload", async () => {
    const flow = await discover();
    expect(flow.complete).toBe(true);
    expect(flow.calls).toHaveLength(7);
    expect(flow.readbacks).toContainEqual({
      after: { caller: "agent", interaction: "todos.complete" },
      read: { caller: "screen", interaction: "todos.list" },
      shared: ["todos"], observed: false,
    });
    expect(flow.readbacks.filter(pair => pair.observed)).toEqual([expect.objectContaining({
      after: { caller: "screen", interaction: "todos.create" },
      read: { caller: "agent", interaction: "todos.list" },
    })]);
    expect(JSON.stringify(flow)).not.toMatch(/Ship the fixture|Ship Boundary|agent-7|"ada"/);
  });

  it("keeps the unwritten update invisible to shape checks but rejects it with a separate expectation", async () => {
    const { generated, comparison, flow } = await demo();
    for (const checks of Object.values(generated)) {
      expect(checks).toMatchObject({ ok: true, checkedInteractions: 5, returned: 5, denied: 0, declaredErrors: 0 });
      expect(checks.outcomes).toEqual(expect.arrayContaining([
        expect.objectContaining({ alias: "complete", returned: 1 }),
        expect.objectContaining({ alias: "reopen", returned: 1 }),
      ]));
      expect(checks.validCasesRun).toBeGreaterThan(0);
      expect(checks.invalidCasesRun).toBeGreaterThan(0);
    }
    expect(flow.debt.findings).toEqual([]);
    expect(flow.calls.every(c => c.outcome === "returned")).toBe(true);
    const { before, after } = comparison;
    expect(comparison.verdict).toBe("regression");
    expect(before.trace.installationDigest).not.toBe(after.trace.installationDigest);
    expect(before.trace.programs).toEqual(after.trace.programs);
    expect(before.verdict).toBe("pass");
    expect(after.verdict).toBe("fail");
    expect(after.evidence.actual).toEqual({ acknowledged: true, sameItem: true, visible: false });
    for (const side of [before, after]) {
      expect(side.trace.calls.map(c => c.interaction)).toEqual(["todos.create", "todos.complete", "todos.list"]);
      expect(side.trace.readbacks.at(-1)).toMatchObject({ observed: true });
      expect(side.trace.debt.completeness.observed).toBe(3);
      expect(side.trace.calls.every(c => c.realization.endsWith(side.trace.installation.split(":").at(-1)!))).toBe(true);
      expect(JSON.stringify(side)).not.toContain("Readback probe");
    }
  });

  it("checks replacements again on a fresh fixture and never blesses a broken baseline", async () => {
    const fixed = todoFixture("fixed", createTodoStore);
    expect((await compare(current, fixed, completion)).verdict).toBe("pass");
    expect((await compare(lostWrite, lostWrite, completion)).verdict).toBe("inconclusive");
  });

  it("withholds suggestions under loss and does not pass an uninstrumented check", async () => {
    const trace = await observe(current, runTodoHost, { capacity: 2 });
    expect(trace.debt.completeness.dropped).toBe(5);
    expect(trace.complete).toBe(false);
    expect(trace.readbacks).toEqual([]);
    expect((await check(() => current(() => {}), completion)).verdict).toBe("inconclusive");
  });

  it("rejects mixed installations and always closes the fixture", async () => {
    const dispose = vi.fn();
    const open: OpenFixture<TodoHost> = async tap => {
      const one = await current(tap);
      const two = await lostWrite(tap);
      return { ...one, bindings: { screen: one.subject.screenBinding, agent: two.subject.agentBinding }, dispose };
    };
    await expect(observe(open, runTodoHost)).rejects.toThrow("one installation");
    expect(dispose).toHaveBeenCalledTimes(1);
    await expect(observe(async tap => ({ ...await current(tap), dispose }), async () => {
      throw new Error("test aborted");
    })).rejects.toThrow("test aborted");
    expect(dispose).toHaveBeenCalledTimes(2);
  });
});

import { createTodoServing } from "../../examples/apps/typescript/todo-multisurface/serve";
import { describe, expect, it } from "vitest";
import { InteractionFault } from "@foxworth/boundary";
import { createTodoHost } from "../../examples/apps/typescript/todo-multisurface/host";
import { runTodoHost } from "../../examples/apps/typescript/todo-multisurface/run";

describe("Todo MVP fixture", () => {
  it("runs one Installation through screen and agent callers", async () => {
    const result = await runTodoHost();

    expect(result.listed).toEqual([
      { id: 1, title: "Ship Boundary", completed: false },
      { id: 2, title: "Teach Boundary", completed: false },
    ]);
    expect(result.created).toEqual({
      id: 3,
      title: "Ship the fixture",
      completed: false,
    });
    expect(result.agentListed).toHaveLength(3);
    expect(result.agentCompleted).toEqual({
      id: 3,
      title: "Ship the fixture",
      completed: true,
    });
    expect(result.screenCompleted).toEqual({
      id: 1,
      title: "Ship Boundary",
      completed: true,
    });
    expect(result.screenReopened).toEqual({
      id: 1,
      title: "Ship Boundary",
      completed: false,
    });
    expect(result.cleared).toEqual({ removed: 3 });
  });

  it("denies the wrong caller and rejects an unselected interaction", async () => {
    const host = await createTodoHost();
    const screenClear = host.screenBinding.resolve("todos.clear");
    if (!screenClear) throw new Error("screen clear interaction was not bound");

    await expect(
      host.agentBinding.invoke(
        { interaction: screenClear, mode: "direct", input: null },
        host.agentContext,
      ),
    ).rejects.toMatchObject({
      cause: "invalid-invocation",
      certainty: "not-started",
    });

    await expect(
      host.agentCaller.call(
        host.agent.handles.complete,
        { id: 2 },
        host.screenContext,
      ),
    ).rejects.toMatchObject({
      cause: "denied",
      certainty: "not-started",
    });
    await expect(
      host.agentCaller.call(
        host.agent.handles.complete,
        { id: 2 },
        host.screenContext,
      ),
    ).rejects.toBeInstanceOf(InteractionFault);
  });

  it("mounts only the two Handoff routes", async () => {
    const serving = await createTodoServing();
    expect(serving.paths).toEqual(["/_boundary/screen", "/_boundary/agent"]);
    expect((await serving.handler(new Request("http://test.local/mcp"))).status).toBe(404);
  });
});

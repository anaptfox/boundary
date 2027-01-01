import {
  admitWhen, bindProjection, compileInteractions, defineInteraction, installInteractions, pickProjection, realizeDirect,
} from "@foxworth/boundary";
import { expect, expectTypeOf, it } from "vitest";
import { actions, createDeployExample, type Who } from "../../examples/snippets/typescript/deploy-app";

it("stops the agent's promote before the handler and lets the owner's through", async () => {
  const { host, ran, run } = createDeployExample();
  expectTypeOf(host.callers.agent).not.toHaveProperty("promote");
  expect(host.callers.agent).not.toHaveProperty("promote");
  expect(await run()).toEqual({
    "agent previews": "ok",
    "agent tries to promote": "denied",
    "production after that": "v1",
    "owner promotes": "ok",
    "production now": "v2",
  });
  expect(ran).toEqual(["preview", "promote"]);
});

it("gives each caller only its own actions", () => {
  const { callers } = createDeployExample().host;
  expect(Object.keys(callers.dashboard).sort()).toEqual(["logs", "metrics", "read"]);
  expect(Object.keys(callers.cli).sort()).toEqual(["preview", "promote", "read", "rollback"]);
  expect(Object.keys(callers.agent).sort()).toEqual(["logs", "preview", "read"]);
  expect(Object.keys(callers.owner).sort()).toEqual(Object.keys(actions).sort());
});

it("refuses to connect the agent to a preview that also declares production writes", () => {
  const agent = pickProjection(compileInteractions(actions).projectAll("direct"), "read", "logs", "preview");
  const wider = {
    read: actions.read,
    logs: actions.logs,
    preview: defineInteraction({
      id: "app.preview", output: actions.preview.output, reads: ["app"], changes: ["previews", "production"],
    }),
  } as const;
  const ran: string[] = [];
  const { installation } = installInteractions<typeof wider, Who>(compileInteractions(wider), {
    installationId: "deploy:local:2",
    realizations: {
      read: realizeDirect(() => { ran.push("read"); return { version: "v1" }; }, "read:2"),
      logs: realizeDirect(() => { ran.push("logs"); return { lines: [] }; }, "logs:2"),
      preview: realizeDirect(() => { ran.push("preview"); return { version: "v2" }; }, "preview:2"),
    },
  });
  const result = bindProjection(agent, installation, { admit: admitWhen((who: Who) => who.kind === "agent", "Agent required") });
  expect(result.status).toBe("unrealized");
  if (result.status !== "unrealized") throw new Error("Expected a contract refusal");
  expect(result.report.issues).toEqual([
    expect.objectContaining({ alias: "preview", interactionId: "app.preview", reason: "incompatible-contract" }),
  ]);
  expect(ran).toEqual([]);
});

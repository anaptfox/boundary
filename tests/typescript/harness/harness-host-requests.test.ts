import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { expect, it } from "vitest";
import { bearerTokenFrom, createHarnessServer } from "../../../packages/harness/core";

type Pilot = Readonly<{ name: string }>;
const refit = defineInteraction({ id: "ship.refit", input: b.object({ part: b.string() }), output: b.string(), reads: [], changes: ["ship"] });

it("returns the host's own request ID to a caller that can only ask", async () => {
  const fitted: string[] = [];
  const queue: string[] = [];
  const host = createHost({ refit }, {
    installationId: "installation:ship", realizationVersion: "1",
    handlers: { refit: ({ part }, _pilot: Pilot) => { fitted.push(part); return part; } },
    requests: {
      refit: {
        previewSchema: b.object({ requestId: b.string() }),
        request: ({ part }, pilot: Pilot) => {
          queue.push(`${pilot.name}:${part}`);
          return { requestId: `request-${queue.length}` };
        },
      },
    },
    callers: {
      captain: { direct: ["refit"], admit: ({ name }) => name === "captain" },
      agent: { direct: [], request: ["refit"], admit: ({ name }) => name === "agent" },
    },
  });
  const server = createHarnessServer<Pilot>({
    app: "ship", version: "1",
    access: ({ request }) => {
      const name = bearerTokenFrom(request);
      return name === "captain" || name === "agent"
        ? { kind: "scoped", principal: name, binding: host.bindings[name], authority: undefined }
        : null;
    },
    context: ({ caller }) => ({ name: caller.kind === "scoped" ? caller.principal : "unknown" }),
  });
  const invoke = async (token: string, body: object) => {
    const response = await server.fetch(new Request("http://ship.local/invoke", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ operation: "ship.refit", ...body }),
    }));
    return { status: response.status, body: await response.json() };
  };

  expect(await invoke("agent", { input: { part: "mast" } })).toMatchObject({
    status: 202,
    body: { ok: true, delivery: "awaiting_confirmation", value: { requestId: "request-1" } },
  });
  expect(queue).toEqual(["agent:mast"]);
  expect(fitted).toEqual([]);

  expect(await invoke("agent", { input: { part: 7 } })).toMatchObject({ body: { ok: false, delivery: "not_started" } });
  expect(queue).toHaveLength(1);

  expect(await invoke("captain", { input: { part: "mast" } })).toMatchObject({ status: 200, body: { delivery: "committed" } });
  expect(fitted).toEqual(["mast"]);
});

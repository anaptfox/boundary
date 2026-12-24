import { b, createHost, declaredInteractionError, defineInteraction } from "@foxworth/boundary";
import { describe, expect, it } from "vitest";
import {
  bearerTokenFrom,
  createHarnessServer,
  createTokenOwnerAuth,
  type CreateHarnessServerOptions,
} from "../src/core";
import { authenticatedOwner } from "./helpers/owner";

const ping = defineInteraction({ id: "door.ping", output: b.string(), reads: [], changes: ["door"] });
const refuse = defineInteraction({
  id: "door.refuse", output: b.string(), errors: { locked: b.object({ by: b.string() }) }, reads: [], changes: [],
});

function door(options: Pick<CreateHarnessServerOptions, "mapDeclaredError"> = {}) {
  let pings = 0;
  const host = createHost({ ping, refuse }, {
    installationId: "installation:door", realizationVersion: "1",
    handlers: {
      ping: () => { pings++; return "pong"; },
      refuse: () => { throw declaredInteractionError(refuse, "locked", { by: "alice" }); },
    },
    callers: { main: { direct: ["ping", "refuse"], admit: () => true } },
  });
  const server = createHarnessServer({
    app: "door", version: "1", binding: host.bindings.main, context: () => undefined,
    owner: authenticatedOwner(createTokenOwnerAuth("secret", "alice")), ...options,
  });
  const invoke = async (body: unknown, token: string | undefined = "secret") => {
    const response = await server.fetch(new Request("http://harness.local/invoke", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  };
  return { invoke, pings: () => pings };
}

describe("invoke admission", () => {
  it.each([[{ facts: { badge: true } }], [[]], [["x"]], ["text"], [0], [false]])(
    "refuses input %j for an operation that takes none", async (input: unknown) => {
      const { invoke, pings } = door();
      expect(await invoke({ operation: "door.ping", input })).toMatchObject({
        status: 400,
        body: { ok: false, delivery: "not_started", error: { code: "INVALID_INPUT", disposition: "validation" } },
      });
      expect(pings()).toBe(0);
    },
  );

  it.each([{}, { input: null }, { input: {} }])("accepts the empty input %j", async (body) => {
    const { invoke, pings } = door();
    expect(await invoke({ operation: "door.ping", ...body })).toMatchObject({ status: 200, body: { value: "pong" } });
    expect(pings()).toBe(1);
  });

  it("answers an unauthenticated caller the same whether or not the operation exists", async () => {
    const { invoke } = door();
    for (const token of ["", "wrong"]) {
      const replies = await Promise.all(["door.ping", "door.nothing", ""].map((operation) =>
        invoke({ operation, requestId: "probe" }, token)));
      expect(replies[0]!.status).toBe(401);
      expect(replies[1]).toEqual(replies[0]);
      expect(replies[2]).toEqual(replies[0]);
    }
    expect((await invoke({ operation: "door.nothing" })).status).toBe(404);
  });

  it("lets the host map declared errors, and ignores a mapper that throws", async () => {
    const mapped = door({
      mapDeclaredError: ({ code, details }) => ({ code: code.toUpperCase(), message: `Held: ${JSON.stringify(details)}` }),
    });
    expect(await mapped.invoke({ operation: "door.refuse" })).toMatchObject({
      status: 422, body: { delivery: "not_completed", error: { code: "LOCKED", message: 'Held: {"by":"alice"}' } },
    });
    const broken = door({ mapDeclaredError: () => { throw new Error("private"); } });
    const reply = await broken.invoke({ operation: "door.refuse" });
    expect(reply).toMatchObject({ status: 422, body: { delivery: "not_completed", error: { code: "locked" } } });
    expect(JSON.stringify(reply)).not.toContain("private");
  });

  it("exports the server's own bearer parsing", () => {
    const read = (authorization?: string) =>
      bearerTokenFrom(new Request("http://x", { headers: authorization ? { authorization } : {} }));
    expect([read("bearer  abc "), read("Basic abc"), read("Bearer "), read()]).toEqual(["abc", undefined, undefined, undefined]);
  });
});

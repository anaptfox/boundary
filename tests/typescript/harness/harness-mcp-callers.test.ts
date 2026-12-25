import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  bearerTokenFrom,
  createGrantRegistry,
  createHarnessServer,
  errorEnvelope,
  grantAccess,
  locationHeaderName,
  type CreateHarnessServerOptions,
  type HarnessAccess,
} from "../../../packages/harness/core";
import { createHarnessMcpHandler, type CreateHarnessMcpHandlerOptions } from "../../../packages/harness/mcp";

type Context = { who: string };
const read = defineInteraction({ id: "ship.read", output: b.string(), reads: ["ship"], changes: [] });
const steer = defineInteraction({ id: "ship.steer", output: b.string(), reads: [], changes: ["ship"] });
const host = createHost({ read, steer }, {
  installationId: "installation:mcp-callers", realizationVersion: "1",
  handlers: {
    read: ({ who }: Context) => `read by ${who}`,
    steer: ({ who }: Context) => `steered by ${who}`,
  },
  callers: {
    reader: { direct: ["read"], admit: () => true },
    pilot: { direct: ["steer"], admit: () => true },
  },
});
const { reader, pilot } = host.bindings;
const sessions = new Map<string, HarnessAccess>([
  ["alice", { kind: "scoped", principal: "alice", binding: reader }],
  ["bob", { kind: "scoped", principal: "bob", binding: pilot }],
]);

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closing.splice(0).reverse()) await close(); });

function serve(
  options: Partial<CreateHarnessServerOptions<any>> = {},
  mcp: Pick<CreateHarnessMcpHandlerOptions, "location" | "forwardHeaders" | "progressive"> = {},
) {
  const seen: Headers[] = [];
  const server = createHarnessServer({
    app: "ship", version: "1",
    access: ({ request }) => {
      seen.push(request.headers);
      return sessions.get(bearerTokenFrom(request) ?? "") ?? null;
    },
    context: ({ caller, location }): Context =>
      ({ who: `${caller.kind === "scoped" ? caller.principal : caller.kind}${location ? ` at ${location}` : ""}` }),
    ...options,
  });
  const handler = createHarnessMcpHandler({ name: "ship", version: "1", server, ...mcp });
  closing.push(() => handler.close());
  const responses: Response[] = [];
  const connect = async (token?: string, headers: Record<string, string> = {}) => {
    const client = new Client({ name: "agent", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://ship.local/mcp"), {
      requestInit: { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } },
      fetch: async (url, init) => {
        const response = await handler.fetch(new Request(url, init));
        responses.push(response.clone());
        return response;
      },
    }));
    closing.push(() => client.close());
    return {
      client,
      tools: async () => (await client.listTools()).tools.map((tool) => tool.name),
      call: async (name: string, args = {}) =>
        (await client.callTool({ name, arguments: args })).structuredContent as { value?: unknown; error?: unknown },
    };
  };
  return { connect, seen, responses };
}

describe("one MCP handler for many callers", () => {
  it("gives simultaneous callers only their own tools", async () => {
    const { connect } = serve({}, { progressive: true });
    const [alice, bob] = await Promise.all([connect("alice"), connect("bob")]);
    const [aliceTools, bobTools] = await Promise.all([alice.tools(), bob.tools()]);
    expect(aliceTools).toContain("read");
    expect(aliceTools).not.toContain("steer");
    expect(bobTools).toContain("steer");
    expect(bobTools).not.toContain("read");
    const replies = await Promise.all([alice.call("read"), bob.call("steer")]);
    expect(replies.map((reply) => reply.value)).toEqual(["read by alice", "steered by bob"]);

    await expect(alice.client.callTool({ name: "steer", arguments: {} })).rejects.toThrow();
    for (const operation of ["steer", "ship.steer"]) {
      expect(await alice.call("harness_describe", { operation })).toMatchObject({ error: { code: "OPERATION_NOT_FOUND" } });
      expect(await alice.call("harness_invoke", { operation })).toMatchObject({ error: { code: "OPERATION_NOT_FOUND" } });
    }
  });

  it("follows a caller whose access changes between requests", async () => {
    const { connect } = serve({}, {});
    sessions.set("carol", { kind: "scoped", principal: "carol", binding: reader });
    const carol = await connect("carol");
    expect(await carol.tools()).toEqual(["read"]);
    sessions.set("carol", { kind: "scoped", principal: "carol", binding: pilot });
    expect((await carol.call("steer")).value).toBe("steered by carol");
    sessions.delete("carol");
    await expect(carol.call("steer")).rejects.toThrow();
  });

  it("answers a refused caller with the server's own refusal", async () => {
    const { connect, responses } = serve();
    for (const token of [undefined, "stranger"]) {
      await expect(connect(token)).rejects.toThrow();
      const refusal = responses.at(-1)!;
      expect(refusal.status).toBe(401);
      expect(refusal.headers.get("www-authenticate")).toBe("Bearer");
      expect(await refusal.json()).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
    }
  });

  it("passes on a refusal the host chose", async () => {
    const { connect, responses } = serve({
      access: () => errorEnvelope({
        code: "SESSION_EXPIRED", disposition: "stale", message: "Sign in again.", retry: "refresh",
      }, { delivery: "not_started" }),
    });
    await expect(connect("alice")).rejects.toThrow();
    // The client then retries with the legacy handshake, so look at its first exchange.
    expect(responses[0]!.status).toBe(409);
    expect(await responses[0]!.json()).toMatchObject({ error: { code: "SESSION_EXPIRED" } });
  });

  it("reports a revoked grant as revoked", async () => {
    const grants = createGrantRegistry({ manifest: reader.manifest });
    const { grant } = await grants.createGrant({ label: "g", interactions: ["ship.read"], modes: ["direct"] });
    const { connect, responses } = serve({ binding: reader, access: grantAccess(grants) });
    const agent = await connect(grant.token);
    expect((await agent.call("read")).value).toBe("read by grant");
    grants.revokeGrant(grant.grantId);
    await expect(agent.call("read")).rejects.toThrow();
    const text = await responses.at(-1)!.text();
    expect(responses.at(-1)!.status).toBeGreaterThanOrEqual(400);
    expect(responses.at(-1)!.status).toBeLessThan(500);
    expect(text).toContain("GRANT_STALE_OR_REVOKED");
    expect(text).not.toContain(grant.token);
  });

  it("uses the caller's location unless the host fixes one", async () => {
    const header = { [locationHeaderName("ship")]: "/mine" };
    const open = await serve().connect("alice", header);
    expect((await open.call("read")).value).toBe("read by alice at /mine");
    const fixed = await serve({}, { location: "/theirs" }).connect("alice", header);
    expect((await fixed.call("read")).value).toBe("read by alice at /theirs");
  });

  it("keeps the server's Origin check", async () => {
    const origin = { origin: "https://evil.example" };
    const { connect, responses } = serve();
    await expect(connect("alice", origin)).rejects.toThrow();
    expect(responses.at(-1)!.status).toBe(403);
    const allowed = await serve({ allowedOrigins: [origin.origin] }).connect("alice", origin);
    expect(await allowed.tools()).toEqual(["read"]);
  });

  it("forwards other headers only when listed", async () => {
    const headers = { cookie: "session=1", "x-internal": "1" };
    const closed = serve();
    await (await closed.connect("alice", headers)).tools();
    expect(closed.seen.some((seen) => seen.has("cookie") || seen.has("x-internal"))).toBe(false);
    const open = serve({}, { forwardHeaders: ["cookie"] });
    await (await open.connect("alice", headers)).tools();
    expect(open.seen.every((seen) => seen.get("cookie") === "session=1" && !seen.has("x-internal"))).toBe(true);
  });
});

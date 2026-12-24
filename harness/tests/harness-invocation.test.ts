import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { createRemoteSession } from "@foxworth/boundary/client";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  bindMessagePortFetch,
  createHarnessClient,
  createHarnessServer,
  createMessagePortFetch,
  createRemoteSessionTransport,
  HarnessInvocationError,
  type CreateHarnessServerOptions,
  type ServerFetch,
} from "../src/core";
import { createHarnessMcpHandler } from "../src/mcp";
import { trustedLocalOwner } from "./helpers/owner";

const app = "counter-fixture";
const add = defineInteraction({
  id: "counter.add",
  input: b.object({ by: b.number() }),
  output: b.object({ count: b.number() }),
  reads: [],
  changes: ["counter"],
});

function counter(version = "1") {
  let count = 0;
  const host = createHost({ add }, {
    installationId: `installation:counter:${version}`,
    realizationVersion: version,
    handlers: { add: ({ by }) => ({ count: (count += by) }) },
    callers: { main: { direct: ["add"], admit: () => true } },
  });
  const server = createHarnessServer({
    app,
    version,
    binding: host.bindings.main,
    owner: trustedLocalOwner("counter-owner"),
    context: () => undefined,
    discovery: { core: ["counter.add"], names: { "counter.add": "add" } },
  });
  return { server, count: () => count };
}

describe("invocation transport", () => {
  it.each(["embedded", "message port"])("enforces the original binding after %s replacement", async (kind) => {
    const first = counter();
    const second = counter("2");
    let target = first.server;
    const route: ServerFetch = (request) => target.fetch(request);
    const channel = kind === "message port" ? new MessageChannel() : undefined;
    const unbind = channel && bindMessagePortFetch(channel.port1, route);
    const portClient = channel && createMessagePortFetch(channel.port2);
    const fetch = portClient?.fetch ?? route;
    const client = createHarnessClient({ app, fetch, expectedBindingDigest: first.server.health().bindingDigest });

    try {
      await expect(client.invoke("add", { by: 1 })).resolves.toMatchObject({
        ok: true, value: { count: 1 },
      });
      target = second.server;
      await expect(client.invoke("add", { by: 1 }, { requestId: "after-replacement" })).resolves.toMatchObject({
        ok: false,
        requestId: "after-replacement",
        delivery: "not_started",
        error: { code: "BINDING_DIGEST_MISMATCH" },
      });
      expect(second.count()).toBe(0);
      await expect(createHarnessClient({ app, fetch }).invoke("add", { by: 1 })).resolves.toMatchObject({
        ok: true, value: { count: 1 },
      });
    } finally {
      portClient?.dispose();
      unbind?.();
      channel?.port1.close();
      channel?.port2.close();
    }
  });

  it.each(["lost reply", "truncated reply", "wrong request ID"])("keeps %s uncertain after one dispatch", async (failure) => {
    const { server, count } = counter();
    let attempts = 0;
    const client = createHarnessClient({
      app,
      fetch: async (request) => {
        attempts++;
        expect(request.redirect).toBe("error");
        const reply = await server.fetch(request);
        if (failure === "lost reply") throw new Error("private transport detail");
        if (failure === "truncated reply") return new Response('{"ok": true,');
        return Response.json({ ...await reply.json(), requestId: "different-call" });
      },
    });

    const result = client.invoke("add", { by: 1 }, { requestId: "once" });
    await expect(result).rejects.toBeInstanceOf(HarnessInvocationError);
    await expect(result).rejects.toMatchObject({
      envelope: { requestId: "once", delivery: "unknown", error: { code: "CARRIER_RESPONSE_LOST", retry: "never" } },
    });
    expect(attempts).toBe(1);
    expect(count()).toBe(1);
  });

  it("reports failures before dispatch with the original request ID", async () => {
    const { server, count } = counter();
    const fetch: ServerFetch = async () => {
      throw Object.assign(new Error("private connector detail"), { dispatched: false });
    };
    for (const expectedBindingDigest of [undefined, server.health().bindingDigest]) {
      const client = createHarnessClient({ app, fetch, expectedBindingDigest });
      await expect(client.invoke("add", { by: 1 }, { requestId: "blocked" })).rejects.toMatchObject({
        envelope: { requestId: "blocked", delivery: "not_started", error: { code: "CARRIER_UNAVAILABLE" } },
      });
    }

    const cancelled = createHarnessClient({ app, fetch: server.fetch });
    await expect(cancelled.invoke("add", { by: 1 }, { requestId: "cancelled", signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ envelope: { requestId: "cancelled", delivery: "not_started" } });
    expect(count()).toBe(0);
  });

  it("returns the same structured uncertainty from core and progressive MCP calls", async () => {
    const { server, count } = counter();
    const dispatched: string[] = [];
    const handler = createHarnessMcpHandler({
      name: app,
      version: "1",
      app,
      progressive: true,
      discovery: server.discovery,
      fetch: async (request) => {
        if (request.method === "POST" && new URL(request.url).pathname === "/invoke") {
          await server.fetch(request);
          dispatched.push(request.headers.get("x-request-id")!);
          throw new Error("private transport detail");
        }
        return server.fetch(request);
      },
    });
    const client = new Client({ name: "fixture", version: "1" }, { versionNegotiation: { mode: "auto" } });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL("http://harness.local/mcp"), {
        fetch: (url, init) => handler.fetch(new Request(url, init)),
      }));
      const direct = await client.callTool({ name: "add", arguments: { by: 1 } });
      const progressive = await client.callTool({
        name: "harness_invoke",
        arguments: { operation: "add", input: { by: 1 }, requestId: "progressive-once" },
      });
      expect(dispatched).toEqual([expect.stringMatching(/^mcp_/u), "progressive-once"]);
      for (const [index, reply] of [direct, progressive].entries()) {
        expect(reply).toMatchObject({
          isError: true,
          structuredContent: {
            requestId: dispatched[index],
            delivery: "unknown",
            error: { code: "CARRIER_RESPONSE_LOST", retry: "never" },
          },
        });
        expect(JSON.stringify(reply)).not.toContain("private transport detail");
      }
      expect(count()).toBe(2);
    } finally {
      await client.close();
      await handler.close();
    }
  });
});

type LimitsOptions = Partial<Pick<
  CreateHarnessServerOptions,
  "basePath" | "context" | "handoffLimits" | "onHostFaultDiagnostic"
>>;

function limitsFixture(options: LimitsOptions = {}) {
  const calls: unknown[] = [];
  const echo = defineInteraction({
    id: "limits.echo",
    input: b.object({ text: b.string() }),
    output: b.object({ text: b.string() }),
    reads: [],
    changes: [],
  });
  const crash = defineInteraction({
    id: "limits.crash",
    output: b.object({ ok: b.boolean() }),
    reads: [],
    changes: ["state"],
  });
  const host = createHost(
    { echo, crash },
    {
      installationId: "installation:limits:test",
      realizationVersion: "1",
      handlers: {
        echo: (input, _context: unknown) => {
          calls.push(input);
          return input;
        },
        crash: () => {
          throw new Error("secret boom");
        },
      },
      callers: { main: { direct: ["echo", "crash"], admit: () => true } },
    },
  );
  const server = createHarnessServer({
    app: "limits",
    version: "1",
    owner: trustedLocalOwner(),
    binding: host.bindings.main,
    context: () => ({}),
    ...options,
  });
  return { server, host, calls };
}

function post(path: string, body: string) {
  return new Request(`http://harness.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": "req_limits" },
    body,
  });
}

describe("harness handoff limits, remote sessions, and host diagnostics", () => {
  it("rejects oversized /invoke bytes with 413 before parsing them", async () => {
    const { server, calls } = limitsFixture({ handoffLimits: { maxPayloadBytes: 256 } });
    // Not JSON: a 413 rather than INVALID_JSON_BODY proves the guard ran first.
    const response = await server.fetch(post("/invoke", "{".repeat(257)));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      ok: false,
      requestId: "req_limits",
      delivery: "not_started",
      error: { code: "PAYLOAD_TOO_LARGE", disposition: "validation" },
    });
    expect(calls).toHaveLength(0);

    // A limit tighter than the host manifest still admits payloads within it.
    const allowed = await server.createClient().invoke("limits.echo", { text: "small" });
    expect(allowed).toMatchObject({ ok: true, value: { text: "small" } });
  });

  it("applies structural limits to /invoke input and the /protocol body", async () => {
    const { server, calls } = limitsFixture({ handoffLimits: { maxStringLength: 16 } });
    const invoked = await server.createClient().invoke("limits.echo", { text: "x".repeat(17) });
    expect(invoked).toMatchObject({
      ok: false,
      delivery: "not_started",
      error: { code: "PAYLOAD_STRING_TOO_LONG", disposition: "validation" },
    });
    expect(calls).toHaveLength(0);

    const tight = limitsFixture({ handoffLimits: { maxPayloadBytes: 256 } });
    const response = await tight.server.fetch(post("/protocol/invoke", "x".repeat(257)));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
  });

  it("runs createRemoteSession over a ServerFetch transport", async () => {
    const seen: string[] = [];
    const { server } = limitsFixture({
      basePath: "/base",
      context: (info) => {
        seen.push(`${info.caller.kind}:${info.location}`);
        return {};
      },
    });
    const session = createRemoteSession({
      transport: createRemoteSessionTransport(server.fetch, {
        baseUrl: "http://harness.local/base",
        app: "limits",
        location: "/repo",
      }),
      expectedInstallationId: "installation:limits:test",
      maxAgeMs: 60_000,
    });
    try {
      const outcome = await session.invoke(
        { interactionId: "limits.echo", mode: "direct" },
        { text: "remote" },
      );
      expect(outcome).toMatchObject({
        certainty: "completed",
        result: { kind: "returned", value: { text: "remote" } },
      });
      expect(seen).toEqual(["owner:/repo"]);
    } finally {
      session.close();
    }
  });

  it("observes host fault diagnostics without exposing them or trusting the observer", async () => {
    const observed: Array<[unknown, string]> = [];
    const { server } = limitsFixture({
      onHostFaultDiagnostic: (diagnostic, info) => {
        observed.push([diagnostic, info.requestId]);
        throw new Error("observer down");
      },
    });
    const client = server.createClient();
    expect((await client.invoke("limits.echo", { text: "fine" })).ok).toBe(true);
    expect(observed).toHaveLength(0);

    const failed = await client.invoke("limits.crash", undefined, { requestId: "req_crash" });
    expect(failed).toMatchObject({
      ok: false,
      delivery: "unknown",
      error: { code: "REALIZATION_FAILED" },
    });
    expect(JSON.stringify(failed)).not.toContain("secret boom");
    expect(observed).toEqual([[
      expect.objectContaining({ error: expect.objectContaining({ message: "secret boom" }) }),
      "req_crash",
    ]]);
  });

  it.each(["DUPLICATE_BOUNDARY_INSTANCE", "FORGED_DEFINITION"])(
    "preserves the %s code from a failed invocation",
    async (code) => {
      const { server } = limitsFixture({
        context: () => {
          throw Object.assign(new Error("foreign boundary"), { code });
        },
      });
      const result = await server.createClient().invoke("limits.echo", { text: "x" });
      expect(result).toMatchObject({ ok: false, delivery: "not_started", error: { code } });
    },
  );
});

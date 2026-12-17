import { describe, expect, it, vi } from "vitest";
import {
  bindProjection,
  compileInteractions,
  defineInteraction,
  direct,
  directRealizationIds,
  implementInteractions,
  installInteractions,
  projectInteractions,
} from "@foxworth/boundary";
import {
  DEFAULT_HANDOFF_LIMITS,
  HandoffError,
  createHandoffInvocation,
} from "@foxworth/boundary/handoff";
import {
  createCompositeHttpHandler,
  createHttpHandler,
  createProtocolHandler,
  route,
} from "@foxworth/boundary/http";
import { portableSchema } from "@foxworth/boundary/program";

const EchoInput = portableSchema<Readonly<{ text: string }>>({
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
});

const interactions = {
  echo: defineInteraction({
    id: "bounds.echo",
    input: EchoInput,
    output: EchoInput,
    reads: ["bounds"],
    changes: [],
  }),
} as const;

function makeFixture() {
  let calls = 0;
  let contextCalls = 0;
  const compiled = compileInteractions(interactions);
  const implementations = implementInteractions(interactions, {
    echo: (input) => {
      calls += 1;
      return { text: input.text };
    },
  });
  const { installation } = installInteractions(compiled, {
    installationId: "deploy:http-bounds:1",
    implementations,
    realizationIds: directRealizationIds(compiled, "v1"),
  });
  const projection = projectInteractions(compiled, {
    echo: direct(compiled.handles.echo),
  });
  const bound = bindProjection(projection, installation, {
    admit: () => ({ decision: "allow" }),
  });
  if (bound.status !== "bound") throw new Error("fixture failed to bind");
  return {
    binding: bound.binding,
    projection,
    context: () => {
      contextCalls += 1;
      return undefined;
    },
    get calls() {
      return calls;
    },
    get contextCalls() {
      return contextCalls;
    },
  };
}

function makeWideJson(keys: number): string {
  const parts: string[] = [];
  for (let index = 0; index < keys; index += 1) {
    parts.push(`"k${index}":${index}`);
  }
  return `{${parts.join(",")}}`;
}

function makeNestedJson(depth: number): string {
  return `${'{"n":'.repeat(depth)}0${"}".repeat(depth)}`;
}

describe("HTTP adapter raw wire byte and structural bounds", () => {
  it("rejects 2 MB and 50k-key raw JSON bodies on createHttpHandler with 413 before JSON.parse", async () => {
    const fixture = makeFixture();
    const handler = createHttpHandler({
      binding: fixture.binding,
      context: fixture.context,
      routes: [route(fixture.projection.handles.echo, { method: "POST", path: "/echo" })],
    });

    const twoMbBody = `{"text":"${"a".repeat(2 * 1024 * 1024)}"}`;
    const fiftyKKeysBody = makeWideJson(50_000);
    expect(Buffer.byteLength(twoMbBody, "utf8")).toBeGreaterThan(DEFAULT_HANDOFF_LIMITS.maxPayloadBytes);
    expect(Buffer.byteLength(fiftyKKeysBody, "utf8")).toBeGreaterThan(DEFAULT_HANDOFF_LIMITS.maxPayloadBytes);

    // Warm up Node's lazy Fetch/undici initialization before spying on JSON.parse.
    void new Response("{}");

    for (const rawBody of [twoMbBody, fiftyKKeysBody]) {
      const request = new Request("https://example.test/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      const parseSpy = vi.spyOn(JSON, "parse");
      let response: Response;
      try {
        response = await handler(request);
      } finally {
        const parseCalls = parseSpy.mock.calls.length;
        parseSpy.mockRestore();
        expect(parseCalls).toBe(0);
      }

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toMatchObject({
        error: {
          kind: "protocol",
          code: "PAYLOAD_TOO_LARGE",
          path: "request.body",
        },
      });
    }

    // Oversized Content-Length is rejected immediately with 413 before JSON.parse.
    const declaredLarge = new Request("https://example.test/echo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(DEFAULT_HANDOFF_LIMITS.maxPayloadBytes + 1),
      },
      body: JSON.stringify({ text: "small" }),
    });
    const declaredSpy = vi.spyOn(JSON, "parse");
    let declaredResponse: Response;
    try {
      declaredResponse = await handler(declaredLarge);
    } finally {
      const parseCalls = declaredSpy.mock.calls.length;
      declaredSpy.mockRestore();
      expect(parseCalls).toBe(0);
    }
    expect(declaredResponse.status).toBe(413);

    expect(fixture.calls).toBe(0);
    expect(fixture.contextCalls).toBe(0);

    // Normal invocation still succeeds cleanly.
    const ok = await handler(new Request("https://example.test/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    }));
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({
      certainty: "completed",
      result: { kind: "returned", value: { text: "hello" } },
    });
    expect(fixture.calls).toBe(1);
  });

  it("rejects 2 MB and 50k-key raw JSON bodies on createProtocolHandler with 413 before JSON.parse", async () => {
    const fixture = makeFixture();
    const handler = createProtocolHandler({
      binding: fixture.binding,
      context: fixture.context,
      path: "/_boundary",
    });

    const twoMbBody = `{"version":1,"input":{"text":"${"b".repeat(2 * 1024 * 1024)}"}}`;
    const fiftyKKeysBody = makeWideJson(50_000);

    for (const rawBody of [twoMbBody, fiftyKKeysBody]) {
      const request = new Request("https://example.test/_boundary/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      const parseSpy = vi.spyOn(JSON, "parse");
      let response: Response;
      try {
        response = await handler(request);
      } finally {
        const parseCalls = parseSpy.mock.calls.length;
        parseSpy.mockRestore();
        expect(parseCalls).toBe(0);
      }

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toMatchObject({
        error: {
          kind: "protocol",
          code: "PAYLOAD_TOO_LARGE",
          path: "request.body",
        },
      });
    }

    expect(fixture.calls).toBe(0);
    expect(fixture.contextCalls).toBe(0);

    // Normal protocol invocation still succeeds cleanly.
    const invocation = await createHandoffInvocation(
      fixture.binding.manifest,
      "bounds.echo",
      "direct",
      { text: "protocol-ok" },
    );
    const ok = await handler(new Request("https://example.test/_boundary/invoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(invocation),
    }));
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({
      certainty: "completed",
      result: { kind: "returned", value: { text: "protocol-ok" } },
    });
    expect(fixture.calls).toBe(1);
  });

  it("supports configurable limits on REST, protocol, and composite handlers without rejecting the manifest", async () => {
    const fixture = makeFixture();
    const rest = createHttpHandler({
      binding: fixture.binding,
      context: fixture.context,
      routes: [route(fixture.projection.handles.echo, { method: "POST", path: "/echo" })],
      limits: { maxPayloadBytes: 64, maxJsonDepth: 4 },
    });

    // Multi-byte UTF-8 payload <= 64 UTF-16 code units but > 64 UTF-8 bytes is rejected before JSON.parse.
    const utf8Over = `{"text":"${"é".repeat(35)}"}`;
    expect(utf8Over.length).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(utf8Over, "utf8")).toBeGreaterThan(64);

    const utf8Request = new Request("https://example.test/echo", {
      method: "POST",
      body: utf8Over,
    });
    const parseSpy = vi.spyOn(JSON, "parse");
    let overResponse: Response;
    try {
      overResponse = await rest(utf8Request);
    } finally {
      const parseCalls = parseSpy.mock.calls.length;
      parseSpy.mockRestore();
      expect(parseCalls).toBe(0);
    }
    expect(overResponse.status).toBe(413);
    await expect(overResponse.json()).resolves.toMatchObject({
      error: { kind: "protocol", code: "PAYLOAD_TOO_LARGE", path: "request.body" },
    });

    // Deeply nested JSON within byte budget is rejected by maxJsonDepth before dispatch.
    const deepResponse = await rest(new Request("https://example.test/echo", {
      method: "POST",
      body: makeNestedJson(6),
    }));
    expect(deepResponse.status).toBe(400);
    await expect(deepResponse.json()).resolves.toMatchObject({
      error: { kind: "protocol", code: "PAYLOAD_TOO_DEEP" },
    });

    // Small valid payload passes even when maxPayloadBytes (64) is smaller than the binding manifest.
    const ok = await rest(new Request("https://example.test/echo", {
      method: "POST",
      body: JSON.stringify({ text: "ok" }),
    }));
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({
      certainty: "completed",
      result: { kind: "returned", value: { text: "ok" } },
    });

    // Composite handler forwards custom limits to both REST and protocol routes.
    const composite = createCompositeHttpHandler({
      binding: fixture.binding,
      context: fixture.context,
      routes: [route(fixture.projection.handles.echo, { method: "POST", path: "/echo" })],
      title: "Bounds Test",
      version: "1.0.0",
      protocolPath: "/_boundary",
      limits: { maxPayloadBytes: 64 },
    });
    const compRest = await composite(new Request("https://example.test/echo", {
      method: "POST",
      body: JSON.stringify({ text: "x".repeat(80) }),
    }));
    expect(compRest.status).toBe(413);

    const compProtocol = await composite(new Request("https://example.test/_boundary/invoke", {
      method: "POST",
      body: JSON.stringify({ text: "x".repeat(80) }),
    }));
    expect(compProtocol.status).toBe(413);
  });

  it("rejects invalid limits at handler construction", () => {
    const fixture = makeFixture();
    expect(() =>
      createHttpHandler({
        binding: fixture.binding,
        context: fixture.context,
        routes: [route(fixture.projection.handles.echo, { method: "POST", path: "/echo" })],
        limits: { maxPayloadBytes: 0 },
      }),
    ).toThrow(HandoffError);

    expect(() =>
      createProtocolHandler({
        binding: fixture.binding,
        context: fixture.context,
        path: "/_boundary",
        limits: { maxJsonDepth: -1 },
      }),
    ).toThrow(HandoffError);
  });
});

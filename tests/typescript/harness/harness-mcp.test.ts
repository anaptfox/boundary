import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  admitAll,
  b,
  bindProjection,
  compileInteractions,
  createHost,
  defineInteraction,
  implementInteractions,
  installInteractions,
  projectInteractions,
  type InteractionInstallation,
} from "@foxworth/boundary";
import {
  createGrantRegistry,
  createHarnessServer,
  grantAccess,
  ownerAccess,
  trustedLocalAccess,
  createTokenOwnerAuth,
  createTypedToolOutput,
  fetchRemoteDiscoveryCatalog,
} from "../../../packages/harness/core/index";
import { createFileSpillSink } from "../../../packages/harness/node/index";
import { createHarnessMcpHandler, createHarnessMcpServer } from "../../../packages/harness/mcp/index";
import { createTestRequestContribution } from "./helpers/request-fixture";

const statusOp = defineInteraction({
  id: "media.status",
  summary: "Check warm daemon status",
  output: b.object({ ok: b.boolean(), location: b.string() }),
  reads: ["daemon"],
  changes: [],
});

const frameOp = defineInteraction({
  id: "media.frame",
  summary: "Capture frame preview",
  input: b.object({ frame: b.number() }),
  output: b.object({
    value: b.object({ frame: b.number() }),
    modelOutput: b.string(),
    media: b.array(
      b.object({
        kind: b.literal("image"),
        mimeType: b.string(),
        base64: b.string(),
      }),
    ),
  }),
  reads: ["scene"],
  changes: [],
});

const inspectDeepOp = defineInteraction({
  id: "media.inspect_deep",
  summary: "Inspect full scene graph tree",
  description: "Returns a large scene dump (non-core; discovered progressively).",
  input: b.object({ count: b.number() }),
  output: b.object({
    value: b.object({ items: b.array(b.string()) }),
    modelOutput: b.string(),
  }),
  reads: ["scene"],
  changes: [],
});

const acceptOp = defineInteraction({
  id: "media.accept",
  summary: "Accept visual baseline (owner only)",
  input: b.object({ id: b.string() }),
  output: b.object({ accepted: b.boolean() }),
  reads: ["baselines"],
  changes: ["baselines"],
});

describe("Progressive Modern MCP Harness binder (@foxworth/boundary/mcp)", () => {
  let client: Client | undefined;
  let handler: ReturnType<typeof createHarnessMcpHandler> | undefined;

  afterEach(async () => {
    await client?.close();
    await handler?.close();
    client = undefined;
    handler = undefined;
  });

  function createFixture() {
    const host = createHost(
      { statusOp, frameOp, inspectDeepOp, acceptOp },
      {
        installationId: "installation:harness:mcp",
        realizationVersion: "1",
        handlers: {
          statusOp: (ctx: { location: string }) => ({ ok: true, location: ctx.location }),
          frameOp: (input) => ({
            value: { frame: input.frame },
            modelOutput: `Captured frame ${input.frame}`,
            media: [{ kind: "image" as const, mimeType: "image/png", base64: "iVBORw0KGgo=" }],
          }),
          inspectDeepOp: (input) => {
            const items = Array.from({ length: input.count }, (_, i) => `node-${i}-payload`);
            return createTypedToolOutput({
              value: { items },
              modelOutput: JSON.stringify({ items }),
            });
          },
          acceptOp: () => ({ accepted: true }),
        },
        callers: {
          all: {
            direct: ["statusOp", "frameOp", "inspectDeepOp", "acceptOp"],
            admit: () => true,
          },
        },
      },
    );

    const server = createHarnessServer({
      app: "studio",
      version: "0.4.0",
      binding: host.bindings.all,
      access: trustedLocalAccess("studio-owner"),
      context: (info) => ({ location: info.location ?? "root" }),
      discovery: {
        core: ["media.status", "media.frame"],
        ownerOnly: ["media.accept"],
        names: {
          "media.status": "status",
          "media.frame": "frame",
          "media.inspect_deep": "inspect_deep",
        },
        tags: { "media.inspect_deep": ["graph", "tree"] },
      },
    });
    return { server };
  }

  it.each(["search", "describe", "invoke"])("cancels in-flight discovery for progressive %s on shutdown", async (tool) => {
    const { server } = createFixture();
    let started!: (signal: AbortSignal) => void;
    const pending = new Promise<AbortSignal>(resolve => { started = resolve; });
    handler = createHarnessMcpHandler({
      name: "studio", version: "1", app: server.app, progressive: true,
      fetch: request => {
        const url = new URL(request.url);
        if (!url.searchParams.has("q") && !url.pathname.endsWith("/media.inspect_deep")) {
          return server.fetch(request);
        }
        started(request.signal);
        return new Promise<Response>((_, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
        });
      },
    });
    client = new Client({ name: "test-agent", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://harness.local/mcp"), {
      fetch: (url, init) => handler!.fetch(new Request(url, init)),
    }));
    const call = client.callTool({
      name: `harness_${tool}`,
      arguments: tool === "search" ? { query: "graph" } : { operation: "media.inspect_deep" },
    });
    const rejected = expect(call).rejects.toThrow();
    const signal = await pending;
    expect(signal.aborted).toBe(false);
    await handler.close();
    await rejected;
    expect(signal.aborted).toBe(true);
  });

  it("exposes compact core tools + progressive search/describe/invoke, emits multimodal images, spills oversized outputs, and blocks ownerOnly ops", async () => {
    const spillDir = mkdtempSync(path.join(tmpdir(), "boundary-mcp-spill-"));
    try {
      const { server } = createFixture();
      handler = createHarnessMcpHandler({
        name: "studio-mcp",
        version: "0.4.0",
        server,
      progressive: true,
        location: "/repo/studio",
        maxInlineBytes: 420,
        spillSink: createFileSpillSink({ dir: spillDir }),
      });

      const transport = new StreamableHTTPClientTransport(
        new URL("http://harness.local/mcp"),
        { fetch: (url, init) => handler!.fetch(new Request(url, init)) },
      );
      client = new Client(
        { name: "test-agent", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
      );
      await client.connect(transport);

      // Only core tools + 3 progressive meta-tools are exposed (not inspect_deep or ownerOnly accept).
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "frame",
        "harness_describe",
        "harness_invoke",
        "harness_search",
        "status",
      ]);

      // Core multimodal tool returns text + native MCP image block.
      const frameRes = await client.callTool({
        name: "frame",
        arguments: { frame: 42 },
      });
      expect(frameRes.isError).toBeFalsy();
      expect(frameRes.content).toEqual([
        { type: "text", text: `committed · ${(frameRes.structuredContent as { requestId: string }).requestId}\nCaptured frame 42` },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ]);
      expect(frameRes.structuredContent).toMatchObject({
        ok: true,
        delivery: "committed",
      });

      // Progressive ladder: search -> describe -> invoke non-core op with spill-to-disk!
      const searched = await client.callTool({
        name: "harness_search",
        arguments: { query: "graph", readOnly: true },
      });
      expect(searched.isError).toBeFalsy();
      expect(searched.structuredContent).toMatchObject({
        ok: true,
        value: {
          operations: [expect.objectContaining({ name: "inspect_deep" })],
        },
      });

      const described = await client.callTool({
        name: "harness_describe",
        arguments: { operation: "inspect_deep" },
      });
      expect(described.isError).toBeFalsy();
      expect(described.structuredContent).toMatchObject({
        ok: true,
        value: {
          interactionId: "media.inspect_deep",
          inputSchema: { type: "object", required: ["count"] },
        },
      });

      const invokedDeep = await client.callTool({
        name: "harness_invoke",
        arguments: { operation: "inspect_deep", input: { count: 50 } },
      });
      expect(invokedDeep.isError).toBeFalsy();
      const firstText = (invokedDeep.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(firstText).toContain("Output truncated:");
      const spilledPath = (
        invokedDeep.structuredContent as { value?: { spilled?: { path?: string } } }
      )?.value?.spilled?.path;
      expect(spilledPath).toContain(spillDir);
      expect(JSON.parse(readFileSync(spilledPath!, "utf8")).items).toHaveLength(50);

      // Owner-only ops look absent over MCP, even to a trusted-local owner.
      const ownerInvoke = await client.callTool({
        name: "harness_invoke",
        arguments: { operation: "media.accept", input: { id: "cand-1" } },
      });
      expect(ownerInvoke.isError).toBe(true);
      expect(ownerInvoke.structuredContent).toMatchObject({
        ok: false,
        delivery: "not_started",
        error: { code: "OPERATION_NOT_FOUND" },
      });
    } finally {
      rmSync(spillDir, { recursive: true, force: true });
    }
  });

  it("supports daemon-relay mode via `{ app, fetch }` without direct server reference", async () => {
    const { server } = createFixture();
    handler = createHarnessMcpHandler({
      name: "studio-relay",
      version: "0.4.0",
      app: server.app,
      fetch: server.fetch,
      location: "/repo/relayed",
      progressive: true,
      metaPrefix: "studio",
    });

    const transport = new StreamableHTTPClientTransport(
      new URL("http://harness.local/mcp"),
      { fetch: (url, init) => handler!.fetch(new Request(url, init)) },
    );
    client = new Client(
      { name: "relay-agent", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(transport);

    const statusRes = await client.callTool({ name: "status", arguments: {} });
    expect(statusRes.isError).toBeFalsy();
    expect(statusRes.structuredContent).toMatchObject({
      ok: true,
      value: { ok: true, location: "/repo/relayed" },
    });
  });

  it("connects remotely via `{ app, fetch, token }` without local DiscoveryCatalog, exposes only granted tools/modes, and fails closed without leaking tokens", async () => {
    const ownerToken = "owner_remote_mcp_secret";
    const defs = { statusOp, frameOp, inspectDeepOp, acceptOp } as const;
    const compiled = compileInteractions(defs);
    let currentInstallation: InteractionInstallation<{ location: string }>;
    const requests = createTestRequestContribution<typeof defs, "statusOp", { location: string }>({
      compiled,
      alias: "statusOp",
      handle: compiled.handles.statusOp,
      getInstallation: () => currentInstallation,
      executionRealizationId: "mcp:status:direct",
      preview: (_input, ctx) => ({ proposal: `status-proposal:${ctx.location}` }),
    });
    const { installation } = installInteractions<typeof defs, { location: string }>(compiled, {
      installationId: "installation:harness:remote-mcp",
      implementations: implementInteractions<typeof defs, { location: string }>(defs, {
        statusOp: (ctx) => ({ ok: true, location: ctx.location }),
        frameOp: (input) => ({
          value: { frame: input.frame },
          modelOutput: `Captured frame ${input.frame}`,
          media: [{ kind: "image" as const, mimeType: "image/png", base64: "iVBORw0KGgo=" }],
        }),
        inspectDeepOp: (input) =>
          createTypedToolOutput({
            value: { items: Array.from({ length: input.count }, (_, i) => `item-${i}`) },
            modelOutput: `items=${input.count}`,
          }),
        acceptOp: () => ({ accepted: true }),
      }),
      requests,
      realizationIds: {
        statusOp: { direct: "mcp:status:direct", request: "mcp:status:request" },
        frameOp: { direct: "mcp:frame:direct" },
        inspectDeepOp: { direct: "mcp:inspect:direct" },
        acceptOp: { direct: "mcp:accept:direct" },
      },
    });
    currentInstallation = installation;
    const projection = projectInteractions(compiled, {
      statusOp: { interaction: compiled.handles.statusOp, modes: ["direct", "request"] },
      frameOp: { interaction: compiled.handles.frameOp, modes: ["direct"] },
      inspectDeepOp: { interaction: compiled.handles.inspectDeepOp, modes: ["direct"] },
      acceptOp: { interaction: compiled.handles.acceptOp, modes: ["direct"] },
    });
    const bound = bindProjection(projection, installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound projection");

    const grants = createGrantRegistry({
      manifest: bound.binding.manifest,
      ownerOnly: ["media.accept"],
    });
    const { grant: scopedGrant } = await grants.createGrant({
      label: "Status Request + Inspect Grant",
      interactions: ["media.status"],
      modes: ["request"],
      scope: { locations: ["/ws/guest"] },
    });
    const { grant: directScopedGrant } = await grants.createGrant({
      label: "Direct Status + Deep Inspect",
      interactions: ["media.status", "media.inspect_deep"],
      modes: ["direct"],
      scope: { locations: ["/ws/guest"] },
    });

    const server = createHarnessServer({
      app: "studio",
      version: "0.4.0",
      binding: bound.binding,
      access: [ownerAccess(createTokenOwnerAuth(ownerToken, "studio-owner")), grantAccess(grants)],
      context: (info) => ({ location: info.location ?? "root" }),
      discovery: {
        core: ["media.status", "media.frame"],
        ownerOnly: ["media.accept"],
        names: {
          "media.status": "status",
          "media.frame": "frame",
          "media.inspect_deep": "inspect_deep",
        },
        tags: { "media.inspect_deep": ["graph"] },
      },
    });

    // 1. Fail closed on missing or invalid token BEFORE registering tools, and NEVER leak bearer tokens.
    const badToken = "bg_super_secret_invalid_token_999";
    await expect(
      createHarnessMcpServer({
        name: "studio-remote-unauth",
        version: "0.4.0",
        app: "studio",
        fetch: server.fetch,
      }),
    ).rejects.toThrow(/401/u);

    let caughtError: Error | undefined;
    try {
      await createHarnessMcpServer({
        name: "studio-remote-bad-token",
        version: "0.4.0",
        app: "studio",
        fetch: server.fetch,
        token: badToken,
        location: "/ws/guest",
      });
    } catch (error) {
      caughtError = error as Error;
    }
    expect(caughtError).toBeDefined();
    expect(caughtError!.message).toContain("403");
    expect(caughtError!.message).not.toContain(badToken);

    // Even if a buggy transport or upstream error echoes the bearer token, fetchRemoteDiscoveryCatalog redacts it.
    const leakyToken = "bg_leaky_token_must_not_appear";
    await expect(
      fetchRemoteDiscoveryCatalog({
        app: "studio",
        token: leakyToken,
        fetch: async () => {
          throw new Error(`upstream rejected Authorization: Bearer ${leakyToken}`);
        },
      }),
    ).rejects.toSatisfy((error: Error) => {
      expect(error.message).toContain("[REDACTED]");
      expect(error.message).not.toContain(leakyToken);
      return true;
    });

    // 2. Remote MCP over `{ app, fetch, token }` with request-only grant exposes ONLY `status`
    //    (never `frame` or `accept`) and invokes `status` in `request` mode!
    handler = createHarnessMcpHandler({
      name: "studio-remote-request",
      version: "0.4.0",
      app: "studio",
      fetch: server.fetch,
      location: "/ws/guest",
      progressive: true,
    });
    const reqTransport = new StreamableHTTPClientTransport(new URL("http://harness.local/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${scopedGrant.token}` } },
      fetch: (url, init) => handler!.fetch(new Request(url, init)),
    });
    client = new Client(
      { name: "remote-guest", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(reqTransport);

    const reqTools = await client.listTools();
    expect(reqTools.tools.map((t) => t.name).sort()).toEqual([
      "harness_describe",
      "harness_invoke",
      "harness_search",
      "status",
    ]);

    const proposedStatus = await client.callTool({ name: "status", arguments: {} });
    expect(proposedStatus.isError).toBeFalsy();
    expect(proposedStatus.structuredContent).toMatchObject({
      ok: true,
      delivery: "awaiting_confirmation",
      value: { preview: { proposal: "status-proposal:/ws/guest" } },
    });

    // Progressive search/describe cannot see ungranted `frame` or `accept`.
    const searchFrame = await client.callTool({
      name: "harness_search",
      arguments: { query: "frame" },
    });
    expect(searchFrame.structuredContent).toMatchObject({
      ok: true,
      value: { totalOperations: 1, operations: [] },
    });

    const descFrame = await client.callTool({
      name: "harness_describe",
      arguments: { operation: "frame" },
    });
    expect(descFrame.isError).toBe(true);
    expect(descFrame.structuredContent).toMatchObject({
      ok: false,
      error: { code: "OPERATION_NOT_FOUND" },
    });

    await client.close();
    await handler.close();
    client = undefined;
    handler = undefined;

    // Known tools stay directly callable by default; mixed modes have separate names.
    handler = createHarnessMcpHandler({
      name: "studio-owner-known",
      version: "0.4.0",
      app: "studio",
      fetch: server.fetch,
      location: "/ws/owner",
    });
    const ownerTransport = new StreamableHTTPClientTransport(new URL("http://harness.local/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${ownerToken}` } },
      fetch: (url, init) => handler!.fetch(new Request(url, init)),
    });
    client = new Client(
      { name: "owner-known-tools", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(ownerTransport);
    const ownerTools = await client.listTools();
    expect(ownerTools.tools.map((tool) => tool.name).sort()).toEqual([
      "frame",
      "status_direct",
      "status_request",
    ]);
    const directStatus = await client.callTool({ name: "status_direct", arguments: {} });
    expect(directStatus.structuredContent).toMatchObject({ ok: true, delivery: "committed" });
    const requestStatus = await client.callTool({ name: "status_request", arguments: {} });
    expect(requestStatus.structuredContent).toMatchObject({
      ok: true,
      delivery: "awaiting_confirmation",
      value: { preview: { proposal: "status-proposal:/ws/owner" } },
    });
    await client.close();
    await handler.close();
    client = undefined;
    handler = undefined;

    // 3. Direct-scoped grant exposes `status` as core and allows progressive discovery of `inspect_deep`,
    //    and fails closed once revoked!
    const remoteCatalog = await fetchRemoteDiscoveryCatalog({
      app: "studio",
      fetch: server.fetch,
      token: directScopedGrant.token,
      location: "/ws/guest",
    });
    expect(remoteCatalog.totalOperations).toBe(2);
    expect(remoteCatalog.listCore().map((op) => op.name)).toEqual(["status"]);
    expect(remoteCatalog.describe("inspect_deep")?.interactionId).toBe("media.inspect_deep");
    expect(remoteCatalog.describe("frame")).toBeUndefined();

    // An unregistered operation is described only when selected, under the same
    // credentials as the one mutation. Revocation must invalidate that capability.
    const reads: string[] = [];
    const failures: Error[] = [];
    let posts = 0;
    handler = createHarnessMcpHandler({
      name: "studio-lazy", version: "1", app: "studio",
      location: "/ws/guest", progressive: true, maxResultBytes: 1024,
      fetch: request => {
        if (request.method === "POST") posts++;
        else reads.push(new URL(request.url).pathname);
        return server.fetch(request);
      },
    }, { onerror: error => failures.push(error) });
    client = new Client({ name: "lazy-client", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://harness.local/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${directScopedGrant.token}` } },
      fetch: (url, init) => handler!.fetch(new Request(url, init)),
    }));
    await client.listTools();
    expect(reads.some(path => path.includes("inspect"))).toBe(false);
    const call = { name: "harness_invoke", arguments: {
      operation: "inspect_deep", input: { count: 500 }, requestId: "inspect1",
    } };
    const result = await client.callTool(call);
    expect(result.structuredContent).toMatchObject({
      requestId: "inspect1", truncated: true, delivery: "committed",
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
    expect(reads.filter(path => path.includes("inspect"))).toHaveLength(1);
    expect(posts).toBe(1);
    grants.revokeGrant(directScopedGrant.grantId);
    // The modern HTTP SDK constructs a fresh server per exchange. Revocation
    // refuses construction before a tool exists, so the transport rejects.
    await expect(client.callTool(call)).rejects.toThrow();
    expect(failures.some(error => error.message.includes("GRANT_STALE_OR_REVOKED"))).toBe(true);
    expect(failures.map(error => error.message).join(" ")).not.toContain(directScopedGrant.token);
    expect(posts).toBe(1);
    let revokedError: Error | undefined;
    try {
      await createHarnessMcpServer({
        name: "studio-remote-revoked",
        version: "0.4.0",
        app: "studio",
        fetch: server.fetch,
        token: directScopedGrant.token,
        location: "/ws/guest",
      });
    } catch (error) {
      revokedError = error as Error;
    }
    expect(revokedError).toBeDefined();
    expect(revokedError!.message).toContain("GRANT_STALE_OR_REVOKED");
    expect(revokedError!.message).not.toContain(directScopedGrant.token);
  });
});

it.each([[2, 2], [1000, 3]])("loads only core details for %i remote operations", async (size, core) => {
  const bindingDigest = `sha256:${"a".repeat(64)}`;
  const operations = Array.from({ length: size }, (_, i) => ({
    interactionId: `records.op${i}`, name: `op${i}`, alias: `op${i}`, modes: ["direct"],
    ownerOnly: false, core: i < core, readOnly: true, tags: [], summary: "read record",
  }));
  for (const progressive of [false, true]) {
    const paths: string[] = [];
    const source = {
      name: "records", app: "records", version: "1", progressive,
      fetch: async (request: Request) => {
        const { pathname, search } = new URL(request.url);
        paths.push(pathname + search);
        const value = pathname === "/discovery"
          ? { bindingDigest, totalOperations: size, operations: search ? operations : operations.slice(0, core) }
          : { ...operations.find(op => pathname.endsWith(op.interactionId)), bindingDigest,
            description: "Read record", inputArity: 0, inputSchema: { type: "object" }, reads: [], changes: [] };
        return Response.json({ ok: true, value, requestId: "discovery", delivery: "committed" });
      },
    };
    const server = await createHarnessMcpServer(source);
    try {
      expect(paths).toHaveLength(1 + core);
      expect(paths[0]).toBe("/discovery");
    } finally { await server.close(); }
    await expect(createHarnessMcpServer({ ...source, fetch: async request => {
      const response = await source.fetch(request);
      if (new URL(request.url).pathname === "/discovery") return response;
      const data = await response.json() as { value: { bindingDigest: string } };
      data.value.bindingDigest = `sha256:${"b".repeat(64)}`;
      return Response.json(data);
    } })).rejects.toThrow("malformed detail");
  }
});

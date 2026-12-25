import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  admitAll,
  b,
  bindProjection,
  compileInteractions,
  createHost,
  defineInteraction,
  implementInteractions,
  installInteractions,
  pickProjection,
  projectInteractions,
  restrictBinding,
  type InteractionInstallation,
} from "@foxworth/boundary";
import { createProjectionClient } from "@foxworth/boundary/client";
import { fetchTransport } from "@foxworth/boundary/http";
import {
  bindMessagePortFetch,
  computeGrantSnapshotDigest,
  createGrantRegistry,
  createHarnessClient,
  createHarnessServer,
  grantAccess,
  ownerAccess,
  createMessagePortFetch,
  createRevisionStore,
  createTokenOwnerAuth,
  createTypedToolOutput,
  errorEnvelope,
  hashGrantToken,
  okEnvelope,
  validateGrantPresentation,
  type AuthenticatedGrant,
  type GrantAuthorizer,
} from "../../../packages/harness/core/index";
import { createTestRequestContribution } from "./helpers/request-fixture";
import {
  compareSemver,
  createFileSpillSink,
  createJobLedger,
  exitCodeForEnvelope,
  formatCliEnvelope,
  readServiceRecord,
  removeServiceRecordIfOwned,
  resolveServiceFilePath,
  resolveXdgStateDir,
  shouldEvict,
  writeNdjsonLine,
  writeServiceRecord,
} from "../../../packages/harness/node/index";

const echo = defineInteraction({
  id: "demo.echo",
  summary: "Echo input with routed workspace location",
  input: b.object({ text: b.string() }),
  output: b.object({
    text: b.string(),
    location: b.string(),
    multimodal: b.boolean(),
  }),
  reads: ["workspace"],
  changes: [],
});

const dump = defineInteraction({
  id: "demo.dump",
  summary: "Return a dual-audience TypedToolOutput",
  input: b.object({ repeat: b.number() }),
  output: b.object({
    value: b.object({ size: b.number() }),
    modelOutput: b.string(),
  }),
  reads: ["workspace"],
  changes: [],
});

describe("Boundary Harness ServerFetch, MessagePort, XDG leader election, JobLedger & CLI", () => {
  it("powers zero-port HarnessClient, native Boundary /protocol, MessagePort, location routing, grants, and spill truncation from one ServerFetch", async () => {
    const spillDir = mkdtempSync(path.join(tmpdir(), "boundary-harness-srv-"));
    try {
      const host = createHost(
        { echo, dump },
        {
          installationId: "installation:harness:server",
          realizationVersion: "1",
          handlers: {
            echo: (
              input,
              ctx: { location: string; multimodal: boolean },
            ) => ({
              text: input.text,
              location: ctx.location,
              multimodal: ctx.multimodal,
            }),
            dump: (input) =>
              createTypedToolOutput({
                value: { size: input.repeat },
                modelOutput: JSON.stringify({ data: "x".repeat(input.repeat) }),
              }),
          },
          callers: {
            main: { direct: ["echo", "dump"], admit: () => true },
          },
        },
      );

      const grants = createGrantRegistry({ manifest: host.bindings.main.manifest });
      const { grant } = await grants.createGrant({
        label: "Scoped Echo Agent",
        interactions: ["demo.echo", "demo.dump"],
        scope: { locations: ["/projects/alpha"] },
      });

      const surface = createRevisionStore({ slide: 1 });
      const harness = createHarnessServer({
        app: "demo-app",
        version: "0.3.0",
        binding: host.bindings.main,
        access: [ownerAccess((req) =>
          req.headers.get("x-owner-secret") === "owner-ok" ? { principal: "demo-owner" } : null,
        ), grantAccess(grants)],
        context: (info) => ({
          location: info.location ?? "default",
          multimodal: info.capabilities.multimodal,
        }),
        discovery: { core: ["demo.echo"] },
        surface,
        spillSink: createFileSpillSink({ dir: spillDir }),
        hooks: [
          {
            name: "advisory-lint",
            onBefore: () => {
              throw new Error("lint binary unavailable");
            },
          },
        ],
      });

      // 1. Embedded zero-port HarnessClient with scoped grant + capabilities + location routing.
      const agentClient = createHarnessClient({
        app: "demo-app",
        fetch: harness.fetch,
        token: grant.token,
        location: "/projects/alpha",
        capabilities: { multimodal: true, maxInlineBytes: 400 },
      });

      const health = await agentClient.health();
      expect(health).toMatchObject({ ok: true, app: "demo-app", version: "0.3.0" });

      const core = await agentClient.listCore();
      expect(core.ok).toBe(true);
      if (core.ok) {
        expect(core.value.operations.map((op) => op.interactionId)).toEqual(["demo.echo"]);
      }

      const invoked = await agentClient.invoke<{
        text: string;
        location: string;
        multimodal: boolean;
      }>("demo.echo", { text: "hello" });
      expect(invoked.ok).toBe(true);
      if (invoked.ok) {
        expect(invoked.delivery).toBe("committed");
        expect(invoked.value).toEqual({
          text: "hello",
          location: "/projects/alpha",
          multimodal: true,
        });
        // Fail-open hook warned visibly without blocking.
        expect(invoked.warnings?.[0]?.code).toBe("HOOK_FAILED");
      }

      // Oversized typed output is truncated + spilled for the granted agent.
      const spilledDump = await agentClient.invoke<{
        value: { size: number };
        modelOutput: string;
        spilled?: { path?: string };
      }>("demo.dump", { repeat: 2000 });
      expect(spilledDump.ok).toBe(true);
      if (spilledDump.ok) {
        expect(spilledDump.value.spilled?.path).toContain(spillDir);
        expect(spilledDump.value.modelOutput).toContain("Output truncated:");
      }

      // 2. Native Boundary /protocol endpoint works on the exact same ServerFetch (with owner auth)!
      const boundaryClient = createProjectionClient(
        fetchTransport({
          baseUrl: "http://harness.local/protocol",
          headers: { "x-owner-secret": "owner-ok" },
          fetch: (input, init) => harness.fetch(new Request(input, init)),
        }),
      );
      const nativeResult = await boundaryClient.call(host.projections.main.handles.echo, {
        text: "native-protocol",
      });
      expect(nativeResult.text).toBe("native-protocol");

      // 3. Single MessagePort bridge works over the exact same ServerFetch!
      const channel = new MessageChannel();
      const unbindPort = bindMessagePortFetch(channel.port1, harness.fetch);
      const portClientFetch = createMessagePortFetch(channel.port2);
      try {
        const portClient = createHarnessClient({
          app: "demo-app",
          fetch: portClientFetch.fetch,
          headers: { "x-owner-secret": "owner-ok" },
          location: "/projects/beta",
        });
        const viaPort = await portClient.invoke<{ text: string; location: string }>("demo.echo", {
          text: "over-port",
        });
        expect(viaPort.ok).toBe(true);
        if (viaPort.ok) {
          expect(viaPort.value.text).toBe("over-port");
          expect(viaPort.value.location).toBe("/projects/beta");
        }
      } finally {
        portClientFetch.dispose();
        unbindPort();
        channel.port1.close();
        channel.port2.close();
      }
    } finally {
      rmSync(spillDir, { recursive: true, force: true });
    }
  });

  it("resolves XDG paths (never /tmp), enforces semver-convergent shouldEvict, and persists 0600 service.json", async () => {
    expect(resolveXdgStateDir("my-app", {}, "/Users/tester")).toBe(
      path.join("/Users/tester", ".local", "state", "my-app"),
    );
    expect(
      resolveServiceFilePath("my-app", { XDG_STATE_HOME: "/custom/state" }, "/Users/tester"),
    ).toBe(path.join("/custom/state", "my-app", "service.json"));

    expect(compareSemver("0.3.0", "0.2.9")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);

    // Dead PID is always evicted.
    expect(
      shouldEvict(
        { appVersion: "9.9.9", protocolVersion: 9, pid: 999_999 },
        { appVersion: "0.1.0", protocolVersion: 1 },
        { checkAlive: () => false },
      ),
    ).toEqual({ evict: true, reason: "process_dead" });

    // Newer live leader is NEVER evicted by an older contender.
    expect(
      shouldEvict(
        { appVersion: "0.4.0", protocolVersion: 1, pid: process.pid },
        { appVersion: "0.3.0", protocolVersion: 1 },
        { checkAlive: () => true },
      ),
    ).toEqual({ evict: false, reason: "newer_leader_running" });

    // Newer contender evicts older live leader.
    expect(
      shouldEvict(
        { appVersion: "0.3.0", protocolVersion: 1, pid: process.pid },
        { appVersion: "0.4.0", protocolVersion: 1 },
        { checkAlive: () => true },
      ),
    ).toEqual({ evict: true, reason: "newer_version" });

    const dir = mkdtempSync(path.join(tmpdir(), "boundary-harness-xdg-"));
    try {
      const file = path.join(dir, "service.json");
      const rec = {
        version: 1 as const,
        app: "demo",
        appVersion: "0.3.0",
        protocolVersion: 1,
        pid: process.pid,
        epoch: "ep_1",
        startedAt: new Date().toISOString(),
        transport: { kind: "tcp" as const, host: "127.0.0.1", port: 4321, url: "http://127.0.0.1:4321" },
      };
      await writeServiceRecord(file, rec);
      if (process.platform !== "win32") {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
      expect(await readServiceRecord(file)).toEqual(rec);
      expect(await removeServiceRecordIfOwned(file, process.pid + 1)).toBe(false);
      expect(await removeServiceRecordIfOwned(file, process.pid)).toBe(true);
      expect(await readServiceRecord(file)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("admits exactly one of two simultaneous claims from separate ledgers", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "harness-claim-"));
    try {
      const first = createJobLedger({ dir });
      const second = createJobLedger({ dir });
      const job = await first.createJob({ kind: "render" });
      const results = await Promise.all([first, second].map(ledger =>
        ledger.claimOwnership(job.jobId, job.ownershipToken)));
      expect(results.filter(result => result.ok)).toHaveLength(1);
      const winner = results.find(result => result.ok);
      expect(await second.getJob(job.jobId)).toEqual(winner?.job);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks crash-isolated jobs with fenced 128-bit ownership tokens and reconciles live workers after restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "boundary-harness-jobs-"));
    try {
      const ledger = createJobLedger({ dir });
      const liveJob = await ledger.createJob({
        kind: "render",
        location: "/repo/a",
        ownerPid: 1001,
        workerPid: 2001,
      });
      const deadJob = await ledger.createJob({
        kind: "render",
        ownerPid: 1001,
        workerPid: 2002,
      });
      expect(liveJob.ownershipToken).toMatch(/^[0-9a-f]{32}$/u);

      // Wrong ownership token is fenced out.
      const rejected = await ledger.claimOwnership(liveJob.jobId, "0".repeat(32));
      expect(rejected).toEqual({ ok: false, reason: "fenced_token_mismatch" });

      // Simulate daemon restart: old owner (1001) died, worker 2001 survived, worker 2002 exited.
      const report = await ledger.reconcileLiveJobs({
        ownerPid: 3001,
        checkAlive: (pid) => pid === 2001 || pid === 3001,
      });
      expect(report.reattached).toHaveLength(1);
      expect(report.reattached[0]?.jobId).toBe(liveJob.jobId);
      expect(report.reattached[0]?.ownerPid).toBe(3001);
      expect(report.reattached[0]?.ownershipToken).not.toBe(liveJob.ownershipToken);
      expect(report.orphanedStopped).toHaveLength(1);
      expect(report.orphanedStopped[0]?.jobId).toBe(deadJob.jobId);
      expect(report.orphanedStopped[0]?.state).toBe("stopped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats CLI envelopes, NDJSON lines, and honest exit codes", () => {
    expect(exitCodeForEnvelope(okEnvelope({ done: true }))).toBe(0);
    expect(
      exitCodeForEnvelope(
        errorEnvelope({ code: "DENIED", disposition: "policy_deny", message: "no" }),
      ),
    ).toBe(2);
    expect(
      exitCodeForEnvelope(
        errorEnvelope({ code: "CONFLICT", disposition: "conflict", message: "stale" }),
      ),
    ).toBe(3);
    expect(
      exitCodeForEnvelope(
        errorEnvelope({ code: "CANCELLED", disposition: "user_reject", message: "stop" }),
      ),
    ).toBe(130);

    const formatted = formatCliEnvelope(okEnvelope({ a: 1 }), { json: true });
    expect(JSON.parse(formatted)).toMatchObject({ ok: true, value: { a: 1 } });

    const lines: string[] = [];
    writeNdjsonLine({ write: (chunk) => { lines.push(String(chunk)); return true; } }, { event: "tick" });
    expect(lines).toEqual(['{"event":"tick"}\n']);
  });

  it("enforces owner/grant auth and browser Origin gates across /events, /surface/*, /protocol, /discovery, and options.routes, plus HarnessClient surface helpers", async () => {
    const ownerToken = "owner_secret_token_12345";
    const host = createHost(
      { echo },
      {
        installationId: "installation:harness:hardening",
        realizationVersion: "1",
        handlers: {
          echo: (input, ctx: { location: string; multimodal: boolean }) => ({
            text: input.text,
            location: ctx.location,
            multimodal: ctx.multimodal,
          }),
        },
        callers: { main: { direct: ["echo"], admit: () => true } },
      },
    );

    const grants = createGrantRegistry({ manifest: host.bindings.main.manifest });
    const { grant } = await grants.createGrant({
      label: "Blob + Surface Grant",
      interactions: ["demo.echo"],
      scope: { locations: ["/repo/a"] },
    });

    const surface = createRevisionStore({ frame: 1 });
    const observedCallers: string[] = [];

    const harness = createHarnessServer({
      app: "secure-app",
      version: "0.5.0",
      binding: host.bindings.main,
      access: [ownerAccess(createTokenOwnerAuth(ownerToken, "secure-owner")), grantAccess(grants)],
      surface,
      context: (info) => ({
        location: info.location ?? "none",
        multimodal: info.capabilities.multimodal,
      }),
      routes: (request, info) => {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname.startsWith("/blobs/")) {
          observedCallers.push(
            info.caller.kind === "grant"
              ? `grant:${info.caller.grant.grantId}`
              : info.caller.kind,
          );
          if (info.caller.kind === "anonymous") {
            return new Response("Unauthorized", { status: 401 });
          }
          return new Response("blob-bytes", {
            status: 206,
            headers: { "content-range": "bytes 0-9/10" },
          });
        }
        return null;
      },
    });

    // 1. /health stays lightweight without auth or Origin block.
    const healthRes = await harness.fetch(
      new Request("http://harness.local/health", {
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(healthRes.status).toBe(200);

    // 2. Unauthenticated requests to non-/health routes are rejected (401).
    for (const req of [
      new Request("http://harness.local/events"),
      new Request("http://harness.local/surface/state"),
      new Request("http://harness.local/surface/wait", { method: "POST", body: "{}" }),
      new Request("http://harness.local/protocol/manifest"),
      new Request("http://harness.local/discovery"),
    ]) {
      const res = await harness.fetch(req);
      expect(res.status, req.url).toBe(401);
    }

    // 3. Browser Origin header is rejected by default (403 ORIGIN_FORBIDDEN) even with valid owner token.
    for (const req of [
      new Request("http://harness.local/events", {
        headers: { authorization: `Bearer ${ownerToken}`, origin: "https://evil.example" },
      }),
      new Request("http://harness.local/surface/state", {
        headers: { authorization: `Bearer ${ownerToken}`, origin: "https://evil.example" },
      }),
      new Request("http://harness.local/protocol/manifest", {
        headers: { authorization: `Bearer ${ownerToken}`, origin: "https://evil.example" },
      }),
      new Request("http://harness.local/blobs/abc", {
        headers: { authorization: `Bearer ${ownerToken}`, origin: "https://evil.example" },
      }),
    ]) {
      const res = await harness.fetch(req);
      expect(res.status, req.url).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: "ORIGIN_FORBIDDEN" } });
    }

    // 4. Owner token (via createTokenOwnerAuth) works cleanly alongside grants on /invoke, /protocol, /surface/*, /events, and custom routes.
    const ownerClient = createHarnessClient({
      app: "secure-app",
      fetch: harness.fetch,
      token: ownerToken,
      location: "/repo/a",
    });
    const ownerInvoke = await ownerClient.invoke<{ text: string }>("demo.echo", { text: "owner" });
    expect(ownerInvoke.ok).toBe(true);

    const ownerState = await ownerClient.surfaceState<{ frame: number }>();
    expect(ownerState.ok).toBe(true);
    if (ownerState.ok) {
      expect(ownerState.value.revision).toBe(0);
      expect(ownerState.value.state).toEqual({ frame: 1 });
    }

    const waitPromise = ownerClient.surfaceWait<{ frame: number }>({
      afterRevision: 0,
      timeoutMs: 1_000,
    });
    await surface.mutate({ expectedRevision: 0 }, () => ({ frame: 2 }));
    const waited = await waitPromise;
    expect(waited.ok).toBe(true);
    if (waited.ok) {
      expect(waited.value.revision).toBe(1);
      expect(waited.value.state).toEqual({ frame: 2 });
    }

    // 5. Scoped grant works on /surface/*, /events, and passes `{ kind: "grant", grant }` into options.routes!
    const grantClient = createHarnessClient({
      app: "secure-app",
      fetch: harness.fetch,
      token: grant.token,
      location: "/repo/a",
    });
    const grantSurface = await grantClient.surfaceState<{ frame: number }>();
    expect(grantSurface.ok).toBe(true);

    // Location-mismatched grant is refused on /events and /surface/state.
    const wrongLocSurface = await grantClient.surfaceState({ location: "/repo/b" });
    expect(wrongLocSurface.ok).toBe(false);
    if (!wrongLocSurface.ok) expect(wrongLocSurface.error.code).toBe("GRANT_LOCATION_DENIED");

    // Unbound grant cannot access /protocol/manifest (prevents leaking full manifest).
    const unboundProto = await harness.fetch(
      new Request("http://harness.local/protocol/manifest", {
        headers: {
          authorization: `Bearer ${grant.token}`,
          [harness.locationHeader]: "/repo/a",
        },
      }),
    );
    expect(unboundProto.status).toBe(403);

    // Custom route GET /blobs/:sha256 receives resolved grant, owner, and anonymous identities.
    const blobGrant = await harness.fetch(
      new Request("http://harness.local/blobs/sha256-test", {
        headers: {
          authorization: `Bearer ${grant.token}`,
          [harness.locationHeader]: "/repo/a",
          range: "bytes=0-9",
        },
      }),
    );
    expect(blobGrant.status).toBe(206);

    const blobOwner = await harness.fetch(
      new Request("http://harness.local/blobs/sha256-test", {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
    );
    expect(blobOwner.status).toBe(206);

    const blobAnon = await harness.fetch(new Request("http://harness.local/blobs/sha256-test"));
    expect(blobAnon.status).toBe(401);

    expect(observedCallers).toEqual([`grant:${grant.grantId}`, "owner", "anonymous"]);

    // 6. Explicit allowedOrigins permits matching browser Origin and still rejects others.
    const corsHarness = createHarnessServer({
      app: "secure-app",
      version: "0.5.0",
      binding: host.bindings.main,
      access: ownerAccess(createTokenOwnerAuth(ownerToken, "secure-owner")),
      allowedOrigins: ["http://localhost:5173"],
      context: () => ({ location: "none", multimodal: false }),
    });
    const allowedOriginRes = await corsHarness.fetch(
      new Request("http://harness.local/discovery", {
        headers: {
          authorization: `Bearer ${ownerToken}`,
          origin: "http://localhost:5173",
        },
      }),
    );
    expect(allowedOriginRes.status).toBe(200);
    const blockedOriginRes = await corsHarness.fetch(
      new Request("http://harness.local/discovery", {
        headers: {
          authorization: `Bearer ${ownerToken}`,
          origin: "https://other.example",
        },
      }),
    );
    expect(blockedOriginRes.status).toBe(403);
  });

  it("scopes GET /discovery and GET /discovery/:name to granted interactions & intersected modes, and supports async hash-only GrantAuthorizer across all harness routes", async () => {
    const ownerToken = "owner_discovery_secret";
    const defs = {
      echo,
      dump,
      admin: defineInteraction({
        id: "demo.admin",
        summary: "Owner-only admin control",
        output: b.object({ ok: b.boolean() }),
        reads: ["admin"],
        changes: ["admin"],
      }),
    } as const;
    const compiled = compileInteractions(defs);
    let currentInstallation: InteractionInstallation<{ location: string; caller: string }>;
    const requests = createTestRequestContribution<
      typeof defs,
      "echo",
      { location: string; caller: string }
    >({
      compiled,
      alias: "echo",
      handle: compiled.handles.echo,
      getInstallation: () => currentInstallation,
      executionRealizationId: "demo:echo:direct",
      preview: (input) => ({ preview: `propose:${(input as { text: string }).text}` }),
    });
    const { installation } = installInteractions<typeof defs, { location: string; caller: string }>(
      compiled,
      {
        installationId: "installation:harness:grant-discovery",
        implementations: implementInteractions<typeof defs, { location: string; caller: string }>(
          defs,
          {
            echo: (input, ctx) => ({
              text: `${input.text}:${ctx.caller}`,
              location: ctx.location,
              multimodal: false,
            }),
            dump: (input) =>
              createTypedToolOutput({
                value: { size: input.repeat },
                modelOutput: `size=${input.repeat}`,
              }),
            admin: () => ({ ok: true }),
          },
        ),
        requests,
        realizationIds: {
          echo: { direct: "demo:echo:direct", request: "demo:echo:request" },
          dump: { direct: "demo:dump:direct" },
          admin: { direct: "demo:admin:direct" },
        },
      },
    );
    currentInstallation = installation;
    const fullProjection = projectInteractions(compiled, {
      echo: { interaction: compiled.handles.echo, modes: ["direct", "request"] },
      dump: { interaction: compiled.handles.dump, modes: ["direct"] },
      admin: { interaction: compiled.handles.admin, modes: ["direct"] },
    });
    const bound = bindProjection(fullProjection, installation, { admit: admitAll });
    if (bound.status !== "bound") throw new Error("expected bound projection");

    // Derive a narrowed Boundary binding for /protocol proof on the direct grant.
    const echoOnlyProjection = pickProjection(fullProjection, "echo");
    const restrictedEcho = restrictBinding(bound.binding, {
      projection: echoOnlyProjection,
      admit: admitAll,
    });
    if (restrictedEcho.status !== "bound") throw new Error("expected restricted binding");

    // Async hash-only GrantAuthorizer:
    // stores ONLY SHA-256 token hashes and token-free AuthenticatedGrant rows.
    const requestOnlyToken = "seat_req_only_token_xyz";
    const directEchoToken = "seat_direct_echo_token_abc";
    const createdAt = "2026-12-06T00:00:00.000Z";

    const makeRow = (
      grantId: string,
      label: string,
      interactions: readonly string[],
      modes: readonly ("direct" | "request")[],
    ): AuthenticatedGrant => {
      const base = {
        label,
        bindingDigest: bound.binding.manifest.bindingDigest,
        interactions,
        modes,
        scope: { locations: ["/ws/main"] },
      };
      return Object.freeze({
        grantId,
        ...base,
        snapshotDigest: computeGrantSnapshotDigest(base),
        createdAt,
      });
    };

    const hashRows = new Map<
      string,
      { row: AuthenticatedGrant; validate?: boolean; binding?: typeof restrictedEcho.binding }
    >([
      [
        hashGrantToken(requestOnlyToken),
        {
          // Deliberately lists both demo.echo (supports direct+request) and demo.dump (direct only)
          // plus demo.admin (ownerOnly). Narrowing MUST keep ONLY demo.echo with modes: ["request"]!
          row: makeRow(
            "seat_req_1",
            "Request-Only Guest",
            ["demo.echo", "demo.dump", "demo.admin"],
            ["request"],
          ),
          validate: false,
        },
      ],
      [
        hashGrantToken(directEchoToken),
        {
          row: makeRow("seat_direct_1", "Direct Echo Guest", ["demo.echo"], ["direct"]),
          validate: true,
          binding: restrictedEcho.binding,
        },
      ],
    ]);

    const asyncHashAuthorizer: GrantAuthorizer = {
      async authenticateGrant(req) {
        await Promise.resolve();
        const entry = hashRows.get(hashGrantToken(req.token));
        if (!entry) {
          return errorEnvelope(
            { code: "GRANT_INVALID", disposition: "policy_deny", message: "Unknown grant token." },
            { requestId: req.requestId, delivery: "not_started" },
          );
        }
        if (entry.validate !== false) {
          const presentation = validateGrantPresentation(entry.row, bound.binding.manifest, createdAt);
          if (!presentation.valid) {
            return errorEnvelope(
              {
                code: "GRANT_STALE_OR_REVOKED",
                disposition: "policy_deny",
                message: `Grant inactive (${presentation.driftReason})`,
              },
              { requestId: req.requestId, delivery: "not_started" },
            );
          }
        }
        if (entry.row.scope.locations && (!req.location || !entry.row.scope.locations.includes(req.location))) {
          return errorEnvelope(
            { code: "GRANT_LOCATION_DENIED", disposition: "policy_deny", message: "Wrong location." },
            { requestId: req.requestId, delivery: "not_started" },
          );
        }
        return {
          ok: true,
          grant: entry.row,
          ...(entry.binding ? { binding: entry.binding } : {}),
        };
      },
      async authorizeGrant(req) {
        const base = await this.authenticateGrant({
          token: req.token,
          location: req.location,
          requestId: req.requestId,
        });
        if (!base.ok) return base;
        if (req.interactionId === "demo.admin") {
          return errorEnvelope(
            { code: "OWNER_ONLY_INTERACTION", disposition: "policy_deny", message: "Owner only." },
            { requestId: req.requestId, delivery: "not_started" },
          );
        }
        if (
          !base.grant.interactions.includes(req.interactionId) ||
          !base.grant.modes.includes(req.mode)
        ) {
          return errorEnvelope(
            { code: "GRANT_SCOPE_DENIED", disposition: "policy_deny", message: "Out of grant scope." },
            { requestId: req.requestId, delivery: "not_started" },
          );
        }
        return base;
      },
    };

    const harness = createHarnessServer({
      app: "demo",
      version: "1.0.0",
      binding: bound.binding,
      access: [ownerAccess(createTokenOwnerAuth(ownerToken, "demo-owner")), grantAccess(asyncHashAuthorizer)],
      discovery: {
        core: ["demo.echo", "demo.dump"],
        ownerOnly: ["demo.admin"],
        names: { "demo.echo": "echo_op", "demo.dump": "dump_op" },
      },
      context: (info) => ({
        location: info.location ?? "none",
        caller: info.caller.kind === "grant" ? info.caller.grant.grantId : info.caller.kind,
      }),
    });

    // 1. Request-only grant: GET /discovery only returns demo.echo with modes: ["request"];
    //    demo.dump (direct-only -> empty mode intersection) and demo.admin (ownerOnly) are dropped.
    const reqClient = createHarnessClient({
      app: "demo",
      fetch: harness.fetch,
      token: requestOnlyToken,
      location: "/ws/main",
    });

    const reqCore = await reqClient.listCore();
    expect(reqCore.ok).toBe(true);
    if (reqCore.ok) {
      expect(reqCore.value.totalOperations).toBe(1);
      expect(reqCore.value.operations.map((op) => ({ id: op.interactionId, modes: op.modes }))).toEqual([
        { id: "demo.echo", modes: ["request"] },
      ]);
    }

    const reqAll = await reqClient.listAll();
    expect(reqAll.ok).toBe(true);
    if (reqAll.ok) {
      expect(reqAll.value.totalOperations).toBe(1);
      expect(reqAll.value.operations.map((op) => op.interactionId)).toEqual(["demo.echo"]);
    }

    // Even ?includeOwnerOnly=true is ignored for grant callers.
    const reqOwnerProbe = await harness.fetch(
      new Request("http://harness.local/discovery?all=true&includeOwnerOnly=true", {
        headers: {
          authorization: `Bearer ${requestOnlyToken}`,
          [harness.locationHeader]: "/ws/main",
        },
      }),
    );
    expect(reqOwnerProbe.status).toBe(200);
    expect(await reqOwnerProbe.json()).toMatchObject({
      ok: true,
      value: { totalOperations: 1, operations: [expect.objectContaining({ interactionId: "demo.echo" })] },
    });

    // Searching for ungranted or dropped ops returns empty.
    const reqSearchDump = await reqClient.search("dump");
    expect(reqSearchDump.ok).toBe(true);
    if (reqSearchDump.ok) expect(reqSearchDump.value.operations).toEqual([]);

    // Probing GET /discovery/:name for ungranted/dropped/ownerOnly ops by id, alias, or name returns 404 (no schema leak).
    for (const probe of ["demo.dump", "dump", "dump_op", "demo.admin", "admin"]) {
      const res = await harness.fetch(
        new Request(`http://harness.local/discovery/${encodeURIComponent(probe)}`, {
          headers: {
            authorization: `Bearer ${requestOnlyToken}`,
            [harness.locationHeader]: "/ws/main",
          },
        }),
      );
      expect(res.status, `probe ${probe}`).toBe(404);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: "OPERATION_NOT_FOUND" } });
    }

    // Describing granted op returns intersected modes and omits direct-only outputSchema.
    const reqDescribeEcho = await reqClient.describe("demo.echo");
    expect(reqDescribeEcho.ok).toBe(true);
    if (reqDescribeEcho.ok) {
      expect(reqDescribeEcho.value.modes).toEqual(["request"]);
      expect(reqDescribeEcho.value.outputSchema).toBeUndefined();
    }

    // Invoking in request mode succeeds asynchronously via hash-only GrantAuthorizer; direct mode is denied.
    const reqInvokeDirect = await reqClient.invoke("demo.echo", { text: "hi" }, { mode: "direct" });
    expect(reqInvokeDirect.ok).toBe(false);
    if (!reqInvokeDirect.ok) expect(reqInvokeDirect.error.code).toBe("GRANT_SCOPE_DENIED");

    const reqInvokeProposal = await reqClient.invoke<{ preview: { preview: string } }>(
      "demo.echo",
      { text: "hi" },
      { mode: "request" },
    );
    expect(reqInvokeProposal.ok).toBe(true);
    if (reqInvokeProposal.ok) {
      expect(reqInvokeProposal.delivery).toBe("awaiting_confirmation");
      expect(reqInvokeProposal.value).toMatchObject({ preview: { preview: "propose:hi" } });
    }

    // 2. Async hash-only GrantAuthorizer works end-to-end across /invoke, /protocol, and /events.
    const directClient = createHarnessClient({
      app: "demo",
      fetch: harness.fetch,
      token: directEchoToken,
      location: "/ws/main",
    });
    const directInvoke = await directClient.invoke<{ text: string; location: string }>(
      "demo.echo",
      { text: "ok" },
    );
    expect(directInvoke.ok).toBe(true);
    if (directInvoke.ok) {
      expect(directInvoke.value).toMatchObject({ text: "ok:seat_direct_1", location: "/ws/main" });
    }

    // /protocol with async hash-only authorizer & derived binding.
    const protoClient = createProjectionClient(
      fetchTransport({
        baseUrl: "http://harness.local/protocol",
        headers: {
          authorization: `Bearer ${directEchoToken}`,
          [harness.locationHeader]: "/ws/main",
        },
        fetch: (input, init) => harness.fetch(new Request(input, init)),
      }),
    );
    const protoRes = await protoClient.call(echoOnlyProjection.handles.echo, { text: "via-proto" });
    expect(protoRes.text).toBe("via-proto:seat_direct_1");

    // /events with async hash-only authorizer.
    const ac = new AbortController();
    const sseRes = await directClient.openEventStream({ signal: ac.signal });
    expect(sseRes.status).toBe(200);
    ac.abort();

    // 3. Owner caller keeps full discovery access including ?includeOwnerOnly=true.
    const ownerDisc = await harness.fetch(
      new Request("http://harness.local/discovery?all=true&includeOwnerOnly=true", {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
    );
    expect(ownerDisc.status).toBe(200);
    const ownerPayload = (await ownerDisc.json()) as {
      ok: true;
      value: { totalOperations: number; operations: Array<{ interactionId: string; modes: string[] }> };
    };
    expect(ownerPayload.value.totalOperations).toBe(3);
    expect(ownerPayload.value.operations.map((op) => op.interactionId).sort()).toEqual([
      "demo.admin",
      "demo.dump",
      "demo.echo",
    ]);
    const ownerEcho = ownerPayload.value.operations.find((op) => op.interactionId === "demo.echo");
    expect(ownerEcho?.modes).toEqual(["direct", "request"]);
  });

  it("supports server.createClient(), fail-closed expectedBindingDigest pinning, and connectLocalDaemon/ensureLocalDaemon", async () => {
    const { connectLocalDaemon, ensureLocalDaemon } = await import("../../../packages/harness/node");
    const host = createHost(
      { echo },
      {
        installationId: "installation:harness:pin-demo",
        realizationVersion: "1",
        handlers: {
          echo: (input, ctx: { location: string; multimodal: boolean }) => ({
            text: input.text,
            location: ctx.location,
            multimodal: ctx.multimodal,
          }),
        },
        callers: {
          main: { direct: ["echo"], admit: () => true },
        },
      },
    );
    const ownerToken = "owner-pin-token";
    const harness = createHarnessServer({
      app: "pin-demo",
      version: "0.2.0",
      binding: host.bindings.main,
      context: (info) => ({
        location: info.location ?? "/default",
        multimodal: info.capabilities.multimodal,
      }),
      access: ownerAccess(createTokenOwnerAuth(ownerToken, "pin-owner")),
    });

    // 1. Zero-port server.createClient() with valid expectedBindingDigest succeeds.
    const goodClient = harness.createClient({
      token: ownerToken,
      expectedBindingDigest: harness.health().bindingDigest,
    });
    const okInvoke = await goodClient.invoke<{ text: string }>("demo.echo", { text: "pinned-ok" });
    expect(okInvoke.ok).toBe(true);
    if (okInvoke.ok) expect(okInvoke.value.text).toBe("pinned-ok");

    // 2. Mismatched expectedBindingDigest fails closed BEFORE invoking.
    const badClient = harness.createClient({
      token: ownerToken,
      expectedBindingDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    });
    const driftInvoke = await badClient.invoke("demo.echo", { text: "should-block" });
    expect(driftInvoke.ok).toBe(false);
    if (!driftInvoke.ok) {
      expect(driftInvoke.error.code).toBe("BINDING_DIGEST_MISMATCH");
      expect(driftInvoke.delivery).toBe("not_started");
    }

    // 3. ensureLocalDaemon starts warm daemon + connectLocalDaemon reuses it with auto-wired token.
    const stateDir = mkdtempSync(path.join(tmpdir(), "harness-ensure-"));
    try {
      const ensured = await ensureLocalDaemon({
        server: harness,
        stateDir,
        token: ownerToken,
      });
      expect(ensured.status).toBe("started");
      try {
        const res1 = await ensured.client.invoke<{ text: string }>("demo.echo", { text: "warm-1" });
        expect(res1.ok).toBe(true);

        const connected = await connectLocalDaemon("pin-demo", {
          serviceFilePath: ensured.serviceFilePath,
          expectedBindingDigest: harness.health().bindingDigest,
        });
        expect(connected).not.toBeNull();
        const res2 = await connected!.client.invoke<{ text: string }>("demo.echo", { text: "warm-2" });
        expect(res2.ok).toBe(true);
        if (res2.ok) expect(res2.value.text).toBe("warm-2");
      } finally {
        if (ensured.status === "started") await ensured.close();
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

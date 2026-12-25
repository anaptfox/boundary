import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { describe, expect, it } from "vitest";
import * as core from "../../../packages/dist/harness.js";
import * as node from "../../../packages/dist/harness/node.js";

const ping = defineInteraction({
  id: "consumer.ping", input: b.object({ text: b.string() }),
  output: b.object({ text: b.string() }), reads: [], changes: [],
});

describe("built remote door consumer", () => {
  it("exports portable remote and opt-in carrier entry points", () => {
    const index = readFileSync(new URL("../../../packages/dist/harness.js", import.meta.url), "utf8");
    const host = readFileSync(new URL("../../../packages/dist/harness/node.js", import.meta.url), "utf8");
    const indexTypes = readFileSync(new URL("../../../packages/dist/harness.d.ts", import.meta.url), "utf8");
    const hostTypes = readFileSync(new URL("../../../packages/dist/harness/node.d.ts", import.meta.url), "utf8");
    expect(index).not.toMatch(/["']node:/u);
    expect(index).not.toContain("@foxworth/tailscale");
    expect(host).not.toContain("@foxworth/tailscale");
    for (const name of ["createRemoteDoor", "createRemoteDoorClient", "fetchRemoteDiscoveryCatalog"]) {
      expect(core).toHaveProperty(name, expect.any(Function));
      expect(indexTypes).toContain(name);
    }
    for (const name of ["createDuplexCarrierFetch", "CarrierTransportError"]) {
      expect(node).toHaveProperty(name, expect.any(Function));
      expect(hostTypes).toContain(name);
    }
  });

  it("supports scoped replay, capture and uncertain approval through a real daemon", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "harness-consumer-"));
    const socketPath = path.join(dir, "door.sock");
    let captures = 0;
    let approvals = 0;
    const controlRecords = new Map<string, { proposalId: string; decision: string }>();
    let decisionPosts = 0;
    let invocations = 0;
    let decisionSocket: Socket | undefined;
    const host = createHost({ ping }, {
      installationId: "installation:consumer", realizationVersion: "1",
      handlers: { ping: (input) => { invocations++; return input; } },
      callers: { main: { direct: ["ping"], admit: () => true } },
    });
    const binding = host.bindings.main;
    const grants = core.createGrantRegistry({ manifest: binding.manifest });
    const makeGrant = (label: string) => grants.createGrant({ label, interactions: ["consumer.ping"], scope: { locations: ["/alpha"] } });
    const { grant } = await makeGrant("mobile");
    const { grant: other } = await makeGrant("other");
    const door = core.createRemoteDoor({
      bindingDigest: binding.manifest.bindingDigest, grants, maxReplayBuffer: 6,
      resolvePrincipal: (info) => info.caller.kind === "grant" ? info.caller.grant.label : null,
      onCapture: () => { captures++; return { saved: true }; },
      recordControlDecision: (proposal, decision) => {
        approvals++;
        const record = { proposalId: proposal.proposalId, decision };
        controlRecords.set(proposal.proposalId, record);
        decisionSocket?.destroy();
        return record;
      },
      readControlStatus: (proposal) => controlRecords.get(proposal.proposalId),
    });
    const server = core.createHarnessServer({
      app: "consumer",
      version: "1.0.0",
      binding,
      access: core.grantAccess(grants),
      routes: async (request, info) => {
        if (request.method === "POST" && new URL(request.url).pathname.endsWith("/decide")) {
          decisionPosts++;
        }
        return door.routes(request, info);
      },
      context: () => undefined,
    });
    const daemon = await node.startLocalDaemon({ server, stateDir: dir, transport: "unix", socketPath });
    if (daemon.status !== "started") throw new Error("Expected a new daemon");
    const carrier = node.createDuplexCarrierFetch({ connect: async () => connect(socketPath) });
    const dropped = node.createDuplexCarrierFetch({ connect: async () => { const socket = connect(socketPath); decisionSocket = socket; return socket; } });
    const options = { app: "consumer", location: "/alpha", expectedBindingDigest: binding.manifest.bindingDigest };
    const client = core.createRemoteDoorClient({ ...options, fetch: carrier.fetch, token: grant.token });
    const outsider = core.createRemoteDoorClient({ ...options, fetch: carrier.fetch, token: other.token });
    const uncertain = core.createRemoteDoorClient({ ...options, fetch: dropped.fetch, token: grant.token });
    try {
      // Unauthenticated requests on a grant-only remote daemon fail closed on both /remote/* and /invoke.
      const unauthClient = core.createRemoteDoorClient({ ...options, fetch: carrier.fetch });
      expect(await unauthClient.presence()).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
      expect(await unauthClient.invoke("consumer.ping", { text: "blocked" })).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
      expect(invocations).toBe(0);

      expect(await client.presence()).toMatchObject({ ok: true, value: { state: "idle", scope: "/alpha" } });
      door.setPresence({ scope: "/alpha", state: "awaiting_approval", pendingApprovals: 1 });
      expect(await client.presence()).toMatchObject({ ok: true, value: { state: "awaiting_approval" } });
      door.setPresence({ scope: "/alpha", state: "active", activeCount: 1 });
      const presence = await client.presence();
      expect(presence).toMatchObject({ ok: true, value: { state: "active" } });
      expect(JSON.stringify(presence)).not.toMatch(/denial|internal|error/u);

      const baseline = await client.pollEvents();
      if (!baseline.ok) throw new Error("baseline failed");
      const abort = new AbortController();
      const stream = await client.openEventStream({ signal: abort.signal });
      if (!(stream instanceof Response) || !stream.body) throw new Error("stream failed");
      const reader = stream.body.getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toContain("event: ready");
      door.publishDisplayEvent({ scope: "/alpha", viewId: "glass", kind: "snapshot", payload: { text: "visible" } });
      door.publishDisplayEvent({ scope: "/beta", viewId: "glass", kind: "snapshot", payload: { text: "secret" } });
      door.publishDisplayEvent({ scope: "/alpha", viewId: "glass", kind: "delta", payload: { text: "updated" } });
      const proposal = door.createProposal({ proposalId: "proposal-1", scope: "/alpha", action: "apply", summary: "Apply", preview: { change: "one" }, allowedPrincipals: ["mobile"] });
      door.createProposal({ proposalId: "secret-proposal", scope: "/beta", action: "apply", summary: "Secret", preview: {}, allowedPrincipals: ["other"] });
      let frames = "";
      while (!frames.includes("event: proposal.created")) frames += decoder.decode((await reader.read()).value);
      expect(frames).toContain("event: display.snapshot");
      expect(frames).toContain("event: display.delta");
      expect(frames).not.toContain("secret");
      abort.abort();
      await reader.cancel().catch(() => undefined);
      const page = await client.pollEvents({ cursor: baseline.value.cursor });
      expect(page).toMatchObject({ ok: true });
      if (!page.ok) throw new Error("poll failed");
      expect(page.value.events.map((event) => event.type)).toEqual(["display.snapshot", "display.delta", "proposal.created"]);
      expect(JSON.stringify(page.value)).not.toContain("secret");
      for (let i = 0; i < 8; i++) door.publishDisplayEvent({ scope: "/alpha", viewId: "glass", kind: "delta", payload: i });
      const lag = await client.pollEvents({ cursor: baseline.value.cursor });
      if (!lag.ok) throw new Error("lag poll failed");
      expect(lag.value.lagged).toMatchObject({ reason: "cursor_expired" });
      const recovered = await client.pollEvents({ cursor: lag.value.cursor });
      expect(recovered).toMatchObject({ ok: true, value: { events: [] } });

      const capture = { captureId: "offline-1", scope: "/alpha", capturedAt: "2026-01-01T00:00:00Z", payload: { text: "offline" } };
      expect(await client.submitCapture(capture)).toMatchObject({ ok: true, value: { deduplicated: false } });
      expect(await client.submitCapture(capture)).toMatchObject({ ok: true, value: { deduplicated: true } });
      expect(await client.submitCapture({ ...capture, payload: { text: "changed" } })).toMatchObject({ ok: false, error: { code: "CAPTURE_CONFLICT" } });
      expect(captures).toBe(1);
      expect(proposal.bindingDigest).toBe(binding.manifest.bindingDigest);
      expect(proposal.allowedPrincipals).toEqual(["mobile"]);
      const decision = { proposalDigest: proposal.proposalDigest, decision: "approve" as const, requestId: "decision-1" };
      expect(await outsider.decideProposal(proposal.proposalId, decision)).toMatchObject({ ok: false, error: { code: "PRINCIPAL_NOT_ALLOWED" } });
      expect(decisionPosts).toBe(1);
      const lost = await uncertain.decideProposal(proposal.proposalId, decision);
      expect(lost).toMatchObject({ ok: false, delivery: "unknown", error: { retry: "never" } });
      expect(core.canSafelyRetry(lost)).toBe(false);
      expect(decisionPosts).toBe(2);
      expect(approvals).toBe(1);
      expect(await client.getProposal(proposal.proposalId)).toMatchObject({ ok: true, value: { status: "decision-recorded", controlStatus: { proposalId: proposal.proposalId, decision: "approve" }, decisionReceipt: { delivery: "committed", requestId: "decision-1", controlRecord: { proposalId: proposal.proposalId, decision: "approve" } } } });
      expect(decisionPosts).toBe(2);
      expect(approvals).toBe(1);
      const drift = core.createRemoteDoorClient({ ...options, expectedBindingDigest: "wrong", fetch: carrier.fetch, token: grant.token });
      expect(await drift.invoke("consumer.ping", { text: "no" })).toMatchObject({ ok: false, delivery: "not_started", error: { code: "BINDING_DIGEST_MISMATCH" } });
      expect(invocations).toBe(0);
      expect(await client.invoke("consumer.ping", { text: "yes" })).toMatchObject({ ok: true, value: { text: "yes" } });
      expect(invocations).toBe(1);
      const liveAbort = new AbortController();
      const liveStream = await client.openEventStream({ signal: liveAbort.signal });
      if (!(liveStream instanceof Response) || !liveStream.body) throw new Error("live stream failed");
      const liveReader = liveStream.body.getReader();
      expect(decoder.decode((await liveReader.read()).value)).toContain("event: ready");
      grants.revokeGrant(grant.grantId);
      door.publishDisplayEvent({ scope: "/alpha", viewId: "glass", kind: "delta", payload: { text: "post-revoke-leaked" } });
      let postRevokeFrames = "";
      while (true) {
        const next = await liveReader.read();
        if (next.done) break;
        postRevokeFrames += decoder.decode(next.value);
      }
      expect(postRevokeFrames).not.toContain("post-revoke-leaked");
      liveAbort.abort();
      for (const result of [await client.presence(), await client.pollEvents(), await client.getProposal(proposal.proposalId), await client.submitCapture(capture)]) {
        expect(result).toMatchObject({ ok: false, error: { code: "GRANT_STALE_OR_REVOKED" } });
      }
    } finally {
      carrier.close(); dropped.close();
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

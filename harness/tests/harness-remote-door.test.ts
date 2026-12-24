import { createHash } from "node:crypto";
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect as connectTcp } from "node:net";
import { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import {
  canSafelyRetry,
  createHarnessServer,
  createGrantRegistry,
  createRemoteDoor,
  createRemoteDoorClient,
  expectedBindingDigestHeader,
  hashGrantToken,
} from "../src/core/index";
import { createDuplexCarrierFetch, startLocalDaemon } from "../src/node/index";
import { authenticatedOwner } from "./helpers/owner";

const ping = defineInteraction({
  id: "remote.ping",
  input: b.object({ value: b.string() }),
  output: b.object({ value: b.string() }),
  reads: [],
  changes: [],
});

const fixture = (
  authorizeScope?: (scope: string) => boolean,
  failAfterControlWrite = false,
  handoffLimits?: { maxPayloadBytes: number },
) => {
  let effects = 0;
  const controlRecords = new Map<string, { proposalId: string; decision: string }>();
  const host = createHost({ ping }, {
    installationId: "installation:harness:remote-door-test",
    realizationVersion: "1",
    handlers: { ping: (input) => { effects++; return { value: input.value }; } },
    callers: { owner: { direct: ["ping"], admit: () => true } },
  });
  const grants = createGrantRegistry({ manifest: host.bindings.owner.manifest });
  const authenticateOwner = (request: Request) =>
    request.headers.get("authorization") === "Bearer owner-secret";
  const door = createRemoteDoor({
    bindingDigest: host.bindings.owner.manifest.bindingDigest,
    authenticateOwner,
    grants,
    handoffLimits,
    authorizeScope: authorizeScope ? (_info, scope) => authorizeScope(scope) : undefined,
    resolvePrincipal: (info) => info.caller.kind === "owner" ? "owner-1" : "agent-1",
    recordControlDecision: (proposal, decision) => {
      const record = { proposalId: proposal.proposalId, decision };
      controlRecords.set(proposal.proposalId, record);
      if (failAfterControlWrite) throw new Error("reply lost after application journal write");
      return record;
    },
    readControlStatus: (proposal) => controlRecords.get(proposal.proposalId),
    onCapture: () => { effects++; return { accepted: true }; },
  });
  const server = createHarnessServer({
    app: "remote-door-test",
    version: "1.0.0",
    binding: host.bindings.owner,
    owner: authenticatedOwner((request) =>
      authenticateOwner(request) ? { principal: "owner-1" } : null,
    ),
    grants,
    routes: door.routes,
    context: () => {},
  });
  const client = (token = "owner-secret", fetch = server.fetch, expectedBindingDigest?: string) => createRemoteDoorClient({
    app: server.app,
    fetch,
    token,
    baseUrl: "http://harness.local",
    expectedBindingDigest,
  });
  return { host, grants, door, server, client, effects: () => effects, decisionsRecorded: () => controlRecords.size };
};

async function json(request: Request, fetch: (request: Request) => Promise<Response>) {
  const response = await fetch(request);
  return { response, body: await response.json() as Record<string, any> };
}

describe("Harness remote door Wave 1", () => {
  it("destroys a late Duplex after deadline and reports that dispatch never started", async () => {
    let socket!: Duplex;
    const carrier = createDuplexCarrierFetch({
      deadlineMs: 15,
      connect: () => new Promise<Duplex>((resolve) => {
        setTimeout(() => {
          socket = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
          resolve(socket);
        }, 35);
      }),
    });
    const error = await carrier.fetch(new Request("http://harness.local/remote/captures", { method: "POST", body: "{}" })).then(
      () => undefined,
      (failure: { code?: string; dispatched?: boolean }) => failure,
    );
    expect(error?.code).toBe("CARRIER_UNAVAILABLE");
    expect(error?.dispatched).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(socket.destroyed).toBe(true);
    carrier.close();
  });

  it("carries HTTP over a host-selected loopback Duplex and resumes the connected socket", async () => {
    const f = fixture();
    const http = createHttpServer(async (incoming, outgoing) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const response = await f.server.fetch(new Request(`http://harness.local${incoming.url}`, {
        method: incoming.method,
        headers,
        ...(chunks.length ? { body: Buffer.concat(chunks), duplex: "half" as const } : {}),
      }));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.headers.get("content-type")?.includes("text/event-stream") && response.body) {
        const reader = response.body.getReader();
        outgoing.once("close", () => { void reader.cancel(); });
        while (!outgoing.destroyed) {
          const part = await reader.read();
          if (part.done) break;
          outgoing.write(Buffer.from(part.value));
        }
        if (!outgoing.destroyed) outgoing.end();
      } else {
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      }
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    const carrier = createDuplexCarrierFetch({ connect: async () => connectTcp(address.port, "127.0.0.1") });
    try {
      const result = await f.client("owner-secret", carrier.fetch).invoke("remote.ping", { value: "over-duplex" });
      expect(result.ok && result.value).toEqual({ value: "over-duplex" });
      const stream = await f.client("owner-secret", carrier.fetch).openEventStream({ scope: "/stream" });
      expect(stream instanceof Response && stream.headers.get("content-type")).toContain("text/event-stream");
      if (stream instanceof Response) void stream.body?.getReader().cancel();
    } finally {
      carrier.close();
      await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("keeps construction opt-in and rejects anonymous, invalid, revoked, and location-mismatched credentials", async () => {
    const f = fixture();
    const { grant } = await f.grants.createGrant({ label: "scoped", interactions: ["remote.ping"], scope: { locations: ["/allowed"] } });
    const plain = await json(new Request("http://harness.local/remote/presence?scope=%2Fallowed"), f.server.fetch);
    expect(plain.body.error.code).toBe("UNAUTHORIZED");
    const invalid = await json(new Request("http://harness.local/remote/presence?scope=%2Fallowed", { headers: { authorization: "Bearer invalid" } }), f.server.fetch);
    expect(invalid.body.error.code).toBe("GRANT_INVALID");
    const revoked = await json(new Request("http://harness.local/remote/presence?scope=%2Fallowed", { headers: { authorization: `Bearer ${grant.token}`, "x-remote-door-test-directory": "/allowed" } }), f.server.fetch);
    expect(revoked.body.ok).toBe(true);
    const mismatch = await json(new Request("http://harness.local/remote/presence?scope=%2Felsewhere", { headers: { authorization: `Bearer ${grant.token}`, "x-remote-door-test-directory": "/elsewhere" } }), f.server.fetch);
    expect(mismatch.body.error.code).toBe("REMOTE_SCOPE_DENIED");
    f.grants.revokeGrant(grant.grantId);
    const stalePaths = [
      ["GET", "/remote/events/poll?scope=%2Fallowed"],
      ["GET", "/remote/proposals/absent?scope=%2Fallowed"],
      ["POST", "/remote/proposals/absent/decide?scope=%2Fallowed"],
      ["GET", "/remote/presence?scope=%2Fallowed"],
      ["POST", "/remote/captures"],
    ] as const;
    for (const [method, route] of stalePaths) {
      const stale = await json(new Request(`http://harness.local${route}`, {
        method,
        headers: { authorization: `Bearer ${grant.token}`, "x-remote-door-test-directory": "/allowed", ...(method === "POST" ? { "content-type": "application/json" } : {}) },
        ...(method === "POST" ? { body: JSON.stringify({ captureId: "stale", scope: "/allowed", capturedAt: "now", payload: {} }) } : {}),
      }), f.server.fetch);
      expect(stale.body.error.code).toBe("GRANT_STALE_OR_REVOKED");
    }
    expect(hashGrantToken(grant.token)).not.toContain(grant.token);
  });

  it("isolates display events by scope, replays cursors, reports lag, and streams SSE", async () => {
    const f = fixture((scope) => scope === "scopeA");
    const baseline = f.door.observations.cursor;
    f.door.publishDisplayEvent({ scope: "scopeA", viewId: "view", kind: "snapshot", payload: { n: 1 } });
    const first = await f.client().pollEvents({ scope: "scopeA", cursor: baseline });
    expect(first.ok && first.value.events).toHaveLength(1);
    f.door.publishDisplayEvent({ scope: "scopeB", viewId: "view", kind: "snapshot", payload: { n: 2 } });
    f.door.publishDisplayEvent({ scope: "scopeA", viewId: "view", kind: "delta", payload: { n: 3 } });
    const isolated = await f.client().pollEvents({ scope: "scopeA", cursor: first.ok ? first.value.cursor : undefined });
    expect(isolated.ok && isolated.value.events).toHaveLength(1);
    expect(isolated.ok && isolated.value.events[0]?.payload).toMatchObject({ scope: "scopeA", payload: { n: 3 } });
    const denied = await f.client().pollEvents({ scope: "scopeB" });
    expect(!denied.ok && denied.error.code).toBe("REMOTE_SCOPE_DENIED");
    const replay = await f.client().pollEvents({ scope: "scopeA", cursor: "other-epoch.0" });
    expect(replay.ok && replay.value.lagged?.reason).toBe("epoch_mismatch");
    const replayStart = `${f.door.observations.epoch}.0`;
    for (let index = 0; index < 260; index++) {
      f.door.publishDisplayEvent({ scope: "scopeA", viewId: "view", kind: "delta", payload: { index } });
    }
    const expired = await f.client().pollEvents({ scope: "scopeA", cursor: replayStart });
    expect(expired.ok && expired.value.lagged?.reason).toBe("cursor_expired");
    const sse = await f.client().openEventStream({ scope: "scopeA", cursor: first.ok ? first.value.cursor : undefined });
    expect(sse instanceof Response && sse.headers.get("content-type")).toContain("text/event-stream");
    if (sse instanceof Response) await sse.body?.cancel();
  });

  it("binds approvals to proposal digest and principal and consumes every decision once", async () => {
    const f = fixture();
    const proposal = f.door.createProposal({ proposalId: "p1", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["z-agent", "owner-1"] });
    expect(proposal.allowedPrincipals).toEqual(["owner-1", "z-agent"]);
    expect(proposal.proposalDigest).toBeTruthy();
    const wrong = await f.client("owner-secret").decideProposal("p1", { proposalDigest: proposal.proposalDigest, decision: "approve" });
    expect(wrong.ok && wrong.value.delivery).toBe("committed");
    const duplicate = await f.client().decideProposal("p1", { proposalDigest: proposal.proposalDigest, decision: "approve" });
    expect(!duplicate.ok && duplicate.error.code).toBe("PROPOSAL_ALREADY_DECIDED");
    expect(f.effects()).toBe(0);
    expect(f.decisionsRecorded()).toBe(1);
    const inspection = await f.client().getProposal("p1");
    expect(inspection.ok && inspection.value.decisionReceipt?.delivery).toBe("committed");
    const concurrent = f.door.createProposal({ proposalId: "concurrent", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["owner-1"] });
    const decisions = await Promise.all([
      f.client().decideProposal("concurrent", { proposalDigest: concurrent.proposalDigest, decision: "approve" }),
      f.client().decideProposal("concurrent", { proposalDigest: concurrent.proposalDigest, decision: "approve" }),
    ]);
    expect(decisions.filter((decision) => decision.ok)).toHaveLength(1);
    expect(decisions.filter((decision) => !decision.ok && decision.error.code === "PROPOSAL_ALREADY_DECIDED")).toHaveLength(1);
    expect(f.effects()).toBe(0);
    expect(f.decisionsRecorded()).toBe(2);
  });

  it("fails closed for wrong principals, digests, binding drift, revocation, expiry, and rejection", async () => {
    let now = "2026-12-09T00:00:00.000Z";
    const f = fixture();
    // Grants resolve to agent-1, while this proposal only allows the owner.
    const { grant } = await f.grants.createGrant({ label: "agent", interactions: ["remote.ping"] });
    const deniedProposal = f.door.createProposal({ proposalId: "principal", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["owner-1"] });
    const agent = f.client(grant.token);
    const principalFailure = await agent.decideProposal("principal", { proposalDigest: deniedProposal.proposalDigest, decision: "approve" });
    expect(!principalFailure.ok && principalFailure.error.code).toBe("PRINCIPAL_NOT_ALLOWED");
    expect(!principalFailure.ok && principalFailure.delivery).toBe("not_started");
    expect(f.effects()).toBe(0);
    expect(f.decisionsRecorded()).toBe(0);

    const rejected = f.door.createProposal({ proposalId: "rejected", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["owner-1"] });
    const rejection = await f.client().decideProposal("rejected", { proposalDigest: rejected.proposalDigest, decision: "reject", reason: "declined" });
    expect(rejection.ok && rejection.value.decision).toBe("reject");
    const afterRejection = await f.client().decideProposal("rejected", { proposalDigest: rejected.proposalDigest, decision: "approve" });
    expect(!afterRejection.ok && afterRejection.error.code).toBe("PROPOSAL_ALREADY_DECIDED");
    expect(f.effects()).toBe(0);
    expect(f.decisionsRecorded()).toBe(1);

    const digestProposal = f.door.createProposal({ proposalId: "digest", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["owner-1"] });
    const digestFailure = await f.client().decideProposal("digest", { proposalDigest: "sha256:wrong" as never, decision: "approve" });
    expect(!digestFailure.ok && digestFailure.error.code).toBe("PROPOSAL_DIGEST_MISMATCH");
    const bindingDrift = f.client("owner-secret", f.server.fetch, "sha256:wrong");
    const driftFailure = await bindingDrift.decideProposal("digest", { proposalDigest: digestProposal.proposalDigest, decision: "approve" });
    expect(!driftFailure.ok && driftFailure.error.code).toBe("BINDING_DIGEST_MISMATCH");

    const revoked = f.door.createProposal({ proposalId: "revoked", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["owner-1"] });
    f.door.revokeProposal(revoked.proposalId, "host cancellation");
    const revokedResult = await f.client().decideProposal("revoked", { proposalDigest: revoked.proposalDigest, decision: "approve" });
    expect(!revokedResult.ok && revokedResult.error.code).toBe("PROPOSAL_REVOKED");

    const expiringDoor = createRemoteDoor({
      bindingDigest: f.host.bindings.owner.manifest.bindingDigest,
      authenticateOwner: (request) => request.headers.get("authorization") === "Bearer owner-secret",
      resolvePrincipal: () => "owner-1",
      recordControlDecision: () => ({ recorded: true }),
      readControlStatus: () => undefined,
      clock: () => now,
    });
    const expired = expiringDoor.createProposal({ proposalId: "expired", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["owner-1"], expiresAt: "2026-12-09T00:00:01.000Z" });
    now = "2026-12-09T00:00:02.000Z";
    const expiredRequest = new Request(`http://harness.local/remote/proposals/${expired.proposalId}/decide`, { method: "POST", headers: { authorization: "Bearer owner-secret", "content-type": "application/json" }, body: JSON.stringify({ proposalDigest: expired.proposalDigest, decision: "approve" }) });
    const expiredResponse = await expiringDoor.routes(expiredRequest, { request: expiredRequest, requestId: "expired-read", caller: { kind: "owner" }, capabilities: {} } as never);
    expect(expiredResponse).not.toBeNull();
    if (!expiredResponse) throw new Error("remote route did not match");
    expect(expiredResponse.status).toBe(409);
    expect((await expiredResponse.json() as any).error.code).toBe("PROPOSAL_EXPIRED");
    expect(f.effects()).toBe(0);
  });

  it("keeps an uncertain Harness decision distinct from application Control status", async () => {
    const f = fixture(undefined, true);
    const proposal = f.door.createProposal({
      proposalId: "control-write-uncertain",
      scope: "/repo",
      action: "apply",
      summary: "Apply",
      preview: { change: "one" },
      allowedPrincipals: ["owner-1"],
    });

    const result = await f.client().decideProposal(proposal.proposalId, {
      proposalDigest: proposal.proposalDigest,
      decision: "approve",
    });
    expect(!result.ok && result.delivery).toBe("unknown");
    expect(!result.ok && result.error.code).toBe("PROPOSAL_DECISION_UNKNOWN");

    const inspection = await f.client().getProposal(proposal.proposalId);
    expect(inspection).toMatchObject({
      ok: true,
      value: {
        status: "decision-unknown",
        controlStatus: { proposalId: proposal.proposalId, decision: "approve" },
        decisionReceipt: { delivery: "unknown" },
      },
    });
    expect(f.effects()).toBe(0);
    expect(f.decisionsRecorded()).toBe(1);
  });

  it("rejects oversized capture and decision bodies before JSON parsing", async () => {
    const maxPayloadBytes = 512;
    const f = fixture(undefined, false, { maxPayloadBytes });
    const proposal = f.door.createProposal({ proposalId: "large", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["owner-1"] });
    const post = (route: string, body: string) => json(new Request(`http://harness.local${route}`, {
      method: "POST",
      headers: { authorization: "Bearer owner-secret", "content-type": "application/json" },
      body,
    }), f.server.fetch);

    for (const route of ["/remote/captures", "/remote/proposals/large/decide"]) {
      // Unparseable text distinguishes the size refusal from a parse failure.
      // The multibyte case is under the limit in characters but over it in UTF-8 bytes.
      for (const body of ["{".repeat(maxPayloadBytes + 1), "é".repeat(maxPayloadBytes / 2 + 1)]) {
        const oversized = await post(route, body);
        expect(oversized.response.status).toBe(413);
        expect(oversized.body).toMatchObject({
          ok: false,
          delivery: "not_started",
          error: { code: "PAYLOAD_TOO_LARGE", disposition: "validation" },
        });
      }
      const atLimit = await post(route, "{".repeat(maxPayloadBytes));
      expect(atLimit.response.status).toBe(400);
      expect(atLimit.body.error.code).toBe("REMOTE_INVALID_BODY");
    }
    expect(f.effects()).toBe(0);
    expect(f.decisionsRecorded()).toBe(0);
    const decided = await f.client().decideProposal("large", { proposalDigest: proposal.proposalDigest, decision: "approve" });
    expect(decided.ok && decided.value.delivery).toBe("committed");
  });

  it("rejects invalid handoff limits at construction", () => {
    expect(() => fixture(undefined, false, { maxPayloadBytes: -1 })).toThrow();
  });

  it("deduplicates captures and exposes only coarse presence", async () => {
    const f = fixture();
    const input = { captureId: "c1", scope: "/repo", capturedAt: "2026-12-09T00:00:00Z", payload: { text: "hello" } };
    const first = await f.client().submitCapture(input);
    expect(first.ok && first.value.deduplicated).toBe(false);
    const duplicate = await f.client().submitCapture(input);
    expect(duplicate.ok && duplicate.value.deduplicated).toBe(true);
    if (!duplicate.ok || !first.ok) throw new Error("capture submission unexpectedly failed");
    expect(duplicate.value.receiptDigest).toBe(first.value.receiptDigest);
    expect(f.effects()).toBe(1);
    expect(f.decisionsRecorded()).toBe(0);
    const conflict = await f.client().submitCapture({ ...input, payload: { text: "other" } });
    expect(!conflict.ok && conflict.error.code).toBe("CAPTURE_CONFLICT");
    const digestMismatch = await f.client().submitCapture({ ...input, captureId: "c2", payloadDigest: "sha256:wrong" as never });
    expect(!digestMismatch.ok && digestMismatch.error.code).toBe("CAPTURE_DIGEST_MISMATCH");
    const received = await f.client().getCapture("c1");
    if (!received.ok || !duplicate.ok) throw new Error("capture receipt was not available");
    expect(received.value.receiptDigest).toBe(duplicate.value.receiptDigest);
    expect(received.value.deduplicated).toBe(false);
    const presence = f.door.setPresence({ state: "active", scope: "/repo", activeCount: 2, pendingApprovals: 1, leaked: "secret" } as never);
    expect(presence).toEqual({ state: "active", scope: "/repo", activeCount: 2, pendingApprovals: 1 });
    const revision = f.door.observations.revision;
    f.door.setPresence({ state: "active", scope: "/repo", activeCount: 2, pendingApprovals: 1 });
    expect(f.door.observations.revision).toBe(revision);
    const response = await f.client().presence({ scope: "/repo" });
    expect(response.ok && Object.keys(response.value).sort()).toEqual(["activeCount", "pendingApprovals", "scope", "state"]);
  });

  it("uses one request attempt and reports unknown after a dispatched response is lost", async () => {
    const f = fixture();
    const proposal = f.door.createProposal({ proposalId: "lost", scope: "/repo", action: "apply", summary: "Apply", preview: {}, allowedPrincipals: ["owner-1"] });
    let posts = 0;
    const droppingFetch = async (request: Request) => {
      if (request.method === "POST" && request.url.includes("/decide")) {
        posts++;
        await f.server.fetch(request);
        throw Object.assign(new Error("socket dropped after dispatch"), { dispatched: true });
      }
      return f.server.fetch(request);
    };
    const client = f.client("owner-secret", droppingFetch);
    const result = await client.decideProposal("lost", { proposalDigest: proposal.proposalDigest, decision: "approve" });
    expect(!result.ok && result.delivery).toBe("unknown");
    expect(!result.ok && result.error.code).toBe("CARRIER_RESPONSE_LOST");
    expect(!result.ok && result.error.retry).toBe("never");
    expect(canSafelyRetry(result)).toBe(false);
    expect(posts).toBe(1);
    expect(f.effects()).toBe(0);
    expect(f.decisionsRecorded()).toBe(1);
    const reconciled = await f.client().getProposal("lost");
    expect(reconciled.ok && reconciled.value.status).toBe("decision-recorded");
    expect(reconciled.ok && reconciled.value.decisionReceipt?.delivery).toBe("committed");
    expect(reconciled.ok && reconciled.value.controlStatus).toEqual({ proposalId: "lost", decision: "approve" });
  });

  it("treats malformed capture and invoke acknowledgements as unknown and reconciles capture read-only", async () => {
    const f = fixture();
    let posts = 0;
    const malformedFetch = async (request: Request) => {
      const response = await f.server.fetch(request);
      if (request.method === "POST" && (request.url.endsWith("/captures") || request.url.endsWith("/invoke"))) {
        posts++;
        await response.arrayBuffer();
        return new Response(request.url.endsWith("/captures") ? "{" : "{\"ok\":true}", { status: 200, headers: { "content-type": "application/json" } });
      }
      return response;
    };
    const client = f.client("owner-secret", malformedFetch);
    const capture = await client.submitCapture({ captureId: "malformed-capture", scope: "/repo", capturedAt: "2026-12-09T00:00:00Z", payload: { ok: true } });
    expect(!capture.ok && capture.delivery).toBe("unknown");
    expect(!capture.ok && capture.error.code).toBe("CARRIER_RESPONSE_LOST");
    expect(!capture.ok && capture.error.retry).toBe("never");
    expect(canSafelyRetry(capture)).toBe(false);
    const receipt = await f.client().getCapture("malformed-capture");
    expect(receipt.ok && receipt.value.captureId).toBe("malformed-capture");
    const invocation = await client.invoke("remote.ping", { value: "one-shot" });
    expect(!invocation.ok && invocation.delivery).toBe("unknown");
    expect(!invocation.ok && invocation.error.code).toBe("CARRIER_RESPONSE_LOST");
    expect(!invocation.ok && invocation.error.retry).toBe("never");
    expect(canSafelyRetry(invocation)).toBe(false);
    expect(posts).toBe(2);
    expect(f.effects()).toBe(2);
  });

  it("treats truncated HTTP bodies after capture and invoke dispatch as unknown without replay", async () => {
    const f = fixture();
    let posts = 0;
    const http = createHttpServer(async (incoming) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const response = await f.server.fetch(new Request(`http://harness.local${incoming.url}`, {
        method: incoming.method,
        headers: { authorization: "Bearer owner-secret", "content-type": "application/json" },
        body: Buffer.concat(chunks),
      }));
      if (incoming.method === "POST" && (incoming.url?.endsWith("/captures") || incoming.url?.endsWith("/invoke"))) {
        posts++;
        await response.arrayBuffer();
        incoming.socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\nConnection: close\r\n\r\n{\"ok\":true");
        incoming.socket.destroy();
        return;
      }
      incoming.socket.write(`HTTP/1.1 ${response.status} ${response.statusText}\r\nConnection: close\r\n\r\n`);
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    const carrier = createDuplexCarrierFetch({ connect: async () => connectTcp(address.port, "127.0.0.1") });
    try {
      const client = f.client("owner-secret", carrier.fetch);
      const capture = await client.submitCapture({ captureId: "truncated", scope: "/repo", capturedAt: "2026-12-09T00:00:00Z", payload: {} });
      expect(!capture.ok && capture.delivery).toBe("unknown");
      expect(!capture.ok && capture.error.retry).toBe("never");
      expect(canSafelyRetry(capture)).toBe(false);
      const invocation = await client.invoke("remote.ping", { value: "truncated" });
      expect(!invocation.ok && invocation.delivery).toBe("unknown");
      expect(!invocation.ok && invocation.error.retry).toBe("never");
      expect(canSafelyRetry(invocation)).toBe(false);
      expect(posts).toBe(2);
      expect(f.effects()).toBe(2);
      const receipt = await f.client().getCapture("truncated");
      expect(receipt.ok && receipt.value.captureId).toBe("truncated");
    } finally {
      carrier.close();
      await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
    }
  });

  const tailscaleVendor = process.env.HARNESS_TAILSCALE_VENDOR_DIR;
  const tailscaleHelper = process.env.HARNESS_TAILSCALE_HELPER_PATH;

  it.skipIf(!tailscaleVendor && !tailscaleHelper)("qualifies the pinned Tailscale carrier artifact hash without enrollment", async () => {
    if (!tailscaleVendor || !tailscaleHelper) {
      throw new Error("Set both HARNESS_TAILSCALE_VENDOR_DIR and HARNESS_TAILSCALE_HELPER_PATH to run carrier qualification");
    }
    const vendor = path.resolve(tailscaleVendor);
    const helper = path.resolve(tailscaleHelper);
    const pin = JSON.parse(await readFile(path.join(vendor, "tailscale.PIN.json"), "utf8"));
    const archive = await readFile(path.join(vendor, pin.artifact));
    expect(createHash("sha256").update(archive).digest("hex")).toBe(pin.sha256);
    expect(pin.version).toBe("0.2.0");
    // Artifact integrity is the fixture gate; it deliberately performs no tailnet enrollment.
    const temp = await mkdtemp(path.join(tmpdir(), "harness-tailscale-"));
    let daemon: Awaited<ReturnType<typeof startLocalDaemon>> | undefined;
    let network: { dial(endpoint: { host: string; port: number }, options?: { signal?: AbortSignal }): Promise<import("node:stream").Duplex>; close(): Promise<void> } | undefined;
    try {
      execFileSync("tar", ["-xzf", path.join(vendor, pin.artifact), "-C", temp]);
      const module = await import(pathToFileURL(path.join(temp, "package/src/index.mjs")).href);
      expect(typeof module.openTailscale).toBe("function");
      const f = fixture();
      const socketPath = path.join(temp, "harness.sock");
      daemon = await startLocalDaemon({ server: f.server, stateDir: path.join(temp, "state"), transport: "unix", socketPath });
      if (daemon.status !== "started") throw new Error("expected fixture Unix daemon to start");
      network = await module.openTailscale({
        directory: path.join(temp, "tailscale-state"),
        hostname: "harness-fixture",
        binaryPath: process.execPath,
        dependencies: {
          spawn: (_binary: string, _args: string[], options: Record<string, unknown>) =>
            spawnProcess(process.execPath, [helper, socketPath, "normal"], options as never),
        },
      });
      const carrier = createDuplexCarrierFetch({
        connect: (signal) => network!.dial({ host: "100.64.1.2", port: 9843 }, { signal }),
      });
      try {
        const result = await f.client("owner-secret", carrier.fetch).invoke("remote.ping", { value: "via-controlled-socks" });
        expect(result.ok && result.value).toEqual({ value: "via-controlled-socks" });
      } finally { carrier.close(); }
    } finally {
      if (network) await network.close();
      if (daemon?.status === "started") await daemon.close();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("refuses implicit unauthenticated owner access on grant-only servers", async () => {
    let effects = 0;
    const host = createHost({ ping }, {
      installationId: "installation:harness:grant-only",
      realizationVersion: "1",
      handlers: { ping: (input) => { effects++; return { value: input.value }; } },
      callers: { owner: { direct: ["ping"], admit: () => true } },
    });
    const grants = createGrantRegistry({ manifest: host.bindings.owner.manifest });
    const door = createRemoteDoor({
      bindingDigest: host.bindings.owner.manifest.bindingDigest,
      grants,
      resolvePrincipal: (info) => info.caller.kind === "owner" ? "owner-1" : info.caller.kind === "grant" ? info.caller.grant.label : null,
      recordControlDecision: () => { effects++; return { recorded: true }; },
      readControlStatus: () => undefined,
    });
    const server = createHarnessServer({
      app: "grant-only",
      version: "1.0.0",
      binding: host.bindings.owner,
      owner: authenticatedOwner(() => null),
      grants,
      routes: door.routes,
      context: () => {},
    });
    const proposal = door.createProposal({
      proposalId: "p-owner",
      scope: "/repo",
      action: "apply",
      summary: "Apply",
      preview: {},
      allowedPrincipals: ["owner-1"],
    });
    const unauthPresence = await json(new Request("http://harness.local/remote/presence?scope=%2Frepo"), server.fetch);
    expect(unauthPresence.response.status).toBe(401);
    expect(unauthPresence.body.error.code).toBe("UNAUTHORIZED");

    const unauthDecide = await json(
      new Request(`http://harness.local/remote/proposals/${proposal.proposalId}/decide?scope=%2Frepo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proposalDigest: proposal.proposalDigest, decision: "approve" }),
      }),
      server.fetch,
    );
    expect(unauthDecide.response.status).toBe(401);
    expect(unauthDecide.body.error.code).toBe("UNAUTHORIZED");
    expect(effects).toBe(0);
  });

  it("closes active SSE streams after grant revocation without delivering post-revocation events", async () => {
    const f = fixture();
    const { grant } = await f.grants.createGrant({
      label: "sse-agent",
      interactions: ["remote.ping"],
      scope: { locations: ["/alpha"] },
    });
    const client = createRemoteDoorClient({
      app: f.server.app,
      fetch: f.server.fetch,
      token: grant.token,
      location: "/alpha",
    });
    const stream = await client.openEventStream({ scope: "/alpha" });
    if (!(stream instanceof Response) || !stream.body) throw new Error("expected SSE stream");
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    const ready = await reader.read();
    expect(decoder.decode(ready.value)).toContain("event: ready");

    f.door.publishDisplayEvent({ scope: "/alpha", viewId: "glass", kind: "snapshot", payload: { step: "before-revoke" } });
    const before = await reader.read();
    expect(decoder.decode(before.value)).toContain("before-revoke");

    f.grants.revokeGrant(grant.grantId);
    f.door.publishDisplayEvent({ scope: "/alpha", viewId: "glass", kind: "delta", payload: { step: "after-revoke-secret" } });

    const remaining: string[] = [];
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      remaining.push(decoder.decode(next.value));
    }
    expect(remaining.join("")).not.toContain("after-revoke-secret");
  });

  it("marks injected Duplex failure before write callback as dispatched unknown and blocks 307/308 redirects", async () => {
    let seenBytes = 0;
    const carrier = createDuplexCarrierFetch({
      connect: async () => new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          seenBytes += chunk.length;
          // Forwarded bytes out of process, then broke before acknowledging write.
          callback(new Error("socket reset mid-write"));
        },
      }),
    });
    try {
      const failure = await carrier.fetch(
        new Request("http://harness.local/remote/captures", { method: "POST", body: JSON.stringify({ captureId: "x" }) }),
      ).then(() => undefined, (err: { code?: string; dispatched?: boolean }) => err);
      expect(seenBytes).toBeGreaterThan(0);
      expect(failure?.code).toBe("CARRIER_RESPONSE_LOST");
      expect(failure?.dispatched).toBe(true);
    } finally {
      carrier.close();
    }

    // Standard Fetch redirect must not resend a POST mutation.
    let posts = 0;
    const redirectServer = createHttpServer((incoming, outgoing) => {
      if (incoming.method === "POST") {
        posts++;
        outgoing.writeHead(308, { location: "/redirected" });
        outgoing.end();
        return;
      }
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));
    const addr = redirectServer.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    try {
      const client = createRemoteDoorClient({
        app: "redirect-test",
        fetch: (request) => globalThis.fetch(request),
        baseUrl: `http://127.0.0.1:${addr.port}`,
        token: "owner-secret",
      });
      const res = await client.submitCapture({
        captureId: "no-redirect",
        scope: "/repo",
        capturedAt: "2026-12-09T00:00:00Z",
        payload: { once: true },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.delivery).toBe("unknown");
        expect(res.error.retry).toBe("never");
      }
      expect(posts).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => redirectServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("enforces expectedBindingDigest server-side on captures, decisions, and invoke, isolates record existence across scopes, and bounds non-SSE deadlines", async () => {
    const f = fixture();
    const { grant: alphaGrant } = await f.grants.createGrant({
      label: "alpha",
      interactions: ["remote.ping"],
      scope: { locations: ["/alpha"] },
    });
    const { grant: betaGrant } = await f.grants.createGrant({
      label: "beta",
      interactions: ["remote.ping"],
      scope: { locations: ["/beta"] },
    });
    const alphaClient = createRemoteDoorClient({ app: f.server.app, fetch: f.server.fetch, token: alphaGrant.token, location: "/alpha" });
    const betaClient = createRemoteDoorClient({ app: f.server.app, fetch: f.server.fetch, token: betaGrant.token, location: "/beta" });

    // Server-side expectedBindingDigest enforcement even if /health preflight is bypassed.
    const badCapture = await json(new Request("http://harness.local/remote/captures", {
      method: "POST",
      headers: {
        authorization: `Bearer ${alphaGrant.token}`,
        "x-remote-door-test-directory": "/alpha",
        "content-type": "application/json",
        [expectedBindingDigestHeader]: "sha256:stale-target",
      },
      body: JSON.stringify({ captureId: "drift-cap", scope: "/alpha", capturedAt: "2026-12-09T00:00:00Z", payload: {} }),
    }), f.server.fetch);
    expect(badCapture.response.status).toBe(409);
    expect(badCapture.body.error.code).toBe("BINDING_DIGEST_MISMATCH");
    expect(badCapture.body.delivery).toBe("not_started");

    const badInvoke = await json(new Request("http://harness.local/invoke", {
      method: "POST",
      headers: {
        authorization: `Bearer ${alphaGrant.token}`,
        "x-remote-door-test-directory": "/alpha",
        "content-type": "application/json",
        [expectedBindingDigestHeader]: "sha256:stale-target",
      },
      body: JSON.stringify({ operation: "remote.ping", input: { value: "blocked" } }),
    }), f.server.fetch);
    expect(badInvoke.response.status).toBe(409);
    expect(badInvoke.body.error.code).toBe("BINDING_DIGEST_MISMATCH");
    expect(badInvoke.body.delivery).toBe("not_started");
    expect(f.effects()).toBe(0);

    // Same captureId in two distinct scopes does not collide, and hidden records are indistinguishable from absent ones.
    const capAlpha = await alphaClient.submitCapture({ captureId: "shared-id", scope: "/alpha", capturedAt: "2026-12-09T00:00:00Z", payload: { side: "a" } });
    const capBeta = await betaClient.submitCapture({ captureId: "shared-id", scope: "/beta", capturedAt: "2026-12-09T00:00:00Z", payload: { side: "b" } });
    expect(capAlpha.ok && capAlpha.value.deduplicated).toBe(false);
    expect(capBeta.ok && capBeta.value.deduplicated).toBe(false);

    await betaClient.submitCapture({ captureId: "beta-only", scope: "/beta", capturedAt: "2026-12-09T00:00:00Z", payload: { secret: true } });
    const hiddenCapture = await alphaClient.getCapture("beta-only", { scope: "/alpha" });
    const absentCapture = await alphaClient.getCapture("does-not-exist", { scope: "/alpha" });
    expect(!hiddenCapture.ok && hiddenCapture.error.code).toBe("CAPTURE_NOT_FOUND");
    expect(!absentCapture.ok && absentCapture.error.code).toBe("CAPTURE_NOT_FOUND");

    f.door.createProposal({ proposalId: "beta-prop", scope: "/beta", action: "apply", summary: "Secret", preview: {}, allowedPrincipals: ["owner-1"] });
    const hiddenProp = await alphaClient.getProposal("beta-prop", { scope: "/alpha" });
    const absentProp = await alphaClient.getProposal("missing-prop", { scope: "/alpha" });
    expect(!hiddenProp.ok && hiddenProp.error.code).toBe("PROPOSAL_NOT_FOUND");
    expect(!absentProp.ok && absentProp.error.code).toBe("PROPOSAL_NOT_FOUND");

    // Carrier deadline remains enforced if a POST mutation tries to label itself text/event-stream.
    const slowSseServer = createHttpServer((_incoming, outgoing) => {
      outgoing.writeHead(200, { "content-type": "text/event-stream" });
      outgoing.write(": stalled\n\n");
    });
    await new Promise<void>((resolve) => slowSseServer.listen(0, "127.0.0.1", resolve));
    const addr = slowSseServer.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    const carrier = createDuplexCarrierFetch({
      // Allow the loopback connection to dispatch under concurrent test load.
      deadlineMs: 500,
      connect: async () => connectTcp(addr.port, "127.0.0.1"),
    });
    try {
      const timedOut = await carrier.fetch(
        new Request("http://harness.local/remote/captures", { method: "POST", body: "{}" }),
      ).then(() => undefined, (err: { code?: string; dispatched?: boolean }) => err);
      expect(timedOut?.code).toBe("CARRIER_RESPONSE_LOST");
      expect(timedOut?.dispatched).toBe(true);

      // Accept: text/event-stream;q=0, lookalike media types, and quoted parameters must NOT disable the deadline.
      for (const accept of [
        "text/event-stream;q=0",
        "text/event-stream-custom",
        'application/json; note=",text/event-stream"',
      ]) {
        const rejectedSse = await carrier.fetch(
          new Request("http://harness.local/remote/events", { method: "GET", headers: { accept } }),
        ).then(() => undefined, (err: { code?: string; dispatched?: boolean }) => err);
        expect(rejectedSse?.code).toBe("CARRIER_RESPONSE_LOST");
        expect(rejectedSse?.dispatched).toBe(true);
      }
    } finally {
      carrier.close();
      await new Promise<void>((resolve, reject) => slowSseServer.close((err) => (err ? reject(err) : resolve())));
    }

    // Stale expectedBindingDigest header on POST /proposals/:id/decide fails closed before effect.
    const prop = f.door.createProposal({
      proposalId: "stale-header-prop",
      scope: "/alpha",
      action: "apply",
      summary: "Apply",
      preview: {},
      allowedPrincipals: ["agent-1"],
    });
    const staleDecision = await json(new Request(`http://harness.local/remote/proposals/${prop.proposalId}/decide?scope=%2Falpha`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${alphaGrant.token}`,
        "x-remote-door-test-directory": "/alpha",
        "content-type": "application/json",
        [expectedBindingDigestHeader]: "sha256:stale-target",
      },
      body: JSON.stringify({ proposalDigest: prop.proposalDigest, decision: "approve" }),
    }), f.server.fetch);
    expect(staleDecision.response.status).toBe(409);
    expect(staleDecision.body.error.code).toBe("BINDING_DIGEST_MISMATCH");
    expect(staleDecision.body.delivery).toBe("not_started");
  });

  it("revalidates grants revoked during async policy checks, rejects malformed receipts, and sanitizes SSE midstream disconnects", async () => {
    let effects = 0;
    let releaseScopeCheck!: () => void;
    let scopeCheckEntered!: () => void;
    const scopeCheckReady = new Promise<void>((resolve) => { scopeCheckEntered = resolve; });
    const host = createHost({ ping }, {
      installationId: "installation:harness:async-revoke",
      realizationVersion: "1",
      handlers: { ping: (input) => ({ value: input.value }) },
      callers: { owner: { direct: ["ping"], admit: () => true } },
    });
    const grants = createGrantRegistry({ manifest: host.bindings.owner.manifest });
    const { grant } = await grants.createGrant({
      label: "async-agent",
      interactions: ["remote.ping"],
      scope: { locations: ["/alpha"] },
    });
    let pauseNext = false;
    const door = createRemoteDoor({
      bindingDigest: host.bindings.owner.manifest.bindingDigest,
      grants,
      resolvePrincipal: (info) => info.caller.kind === "grant" ? info.caller.grant.label : null,
      recordControlDecision: () => ({ recorded: true }),
      readControlStatus: () => undefined,
      authorizeScope: async (_info, scope) => {
        if (pauseNext) {
          pauseNext = false;
          scopeCheckEntered();
          await new Promise<void>((resolve) => { releaseScopeCheck = resolve; });
        }
        return scope === "/alpha";
      },
      onCapture: () => { effects++; return { ok: true }; },
    });
    const server = createHarnessServer({
      app: "async-revoke",
      version: "1.0.0",
      binding: host.bindings.owner,
      owner: authenticatedOwner(() => null),
      grants,
      routes: door.routes,
      context: () => {},
    });
    const client = createRemoteDoorClient({ app: server.app, fetch: server.fetch, token: grant.token, location: "/alpha" });
    pauseNext = true;
    const pendingCapture = client.submitCapture({
      captureId: "revoked-in-flight",
      scope: "/alpha",
      capturedAt: "2026-12-09T00:00:00Z",
      payload: { text: "race" },
    });
    await scopeCheckReady;
    grants.revokeGrant(grant.grantId);
    releaseScopeCheck();
    const raceResult = await pendingCapture;
    expect(!raceResult.ok && raceResult.error.code).toBe("GRANT_STALE_OR_REVOKED");
    expect(!raceResult.ok && raceResult.delivery).toBe("not_started");
    expect(effects).toBe(0);

    // Invalid receipt shape, mismatched digest, or inner delivery:"unknown" is never reported as committed.
    const forgedClient = createRemoteDoorClient({
      app: "forged-receipt",
      fetch: async () => new Response(JSON.stringify({ ok: true, requestId: "r1", delivery: "committed", value: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });
    const forgedDecision = await forgedClient.decideProposal("p1", { proposalDigest: "sha256:abc" as never, decision: "approve" });
    expect(!forgedDecision.ok && forgedDecision.delivery).toBe("unknown");
    expect(!forgedDecision.ok && forgedDecision.error.code).toBe("CARRIER_RESPONSE_LOST");
    const forgedCapture = await forgedClient.submitCapture({ captureId: "c1", scope: "/alpha", capturedAt: "2026-12-09T00:00:00Z", payload: {} });
    expect(!forgedCapture.ok && forgedCapture.delivery).toBe("unknown");
    expect(!forgedCapture.ok && forgedCapture.error.code).toBe("CARRIER_RESPONSE_LOST");

    const unknownInnerDecisionClient = createRemoteDoorClient({
      app: "forged-inner-decision",
      fetch: async () => new Response(JSON.stringify({
        ok: true,
        requestId: "r2",
        delivery: "committed",
        value: {
          proposalId: "p1",
          proposalDigest: "sha256:abc",
          decision: "approve",
          principalId: "owner-1",
          requestId: "r2",
          decidedAt: "2026-12-09T00:00:00Z",
          delivery: "unknown",
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const unknownInnerDecision = await unknownInnerDecisionClient.decideProposal("p1", { proposalDigest: "sha256:abc" as never, decision: "approve" });
    expect(!unknownInnerDecision.ok && unknownInnerDecision.delivery).toBe("unknown");

    const wrongDigestCaptureClient = createRemoteDoorClient({
      app: "forged-capture-digest",
      fetch: async () => new Response(JSON.stringify({
        ok: true,
        requestId: "r3",
        delivery: "committed",
        value: {
          captureId: "c1",
          scope: "/alpha",
          payloadDigest: "sha256:wrong",
          receivedAt: "2026-12-09T00:00:00Z",
          receiptDigest: "sha256:wrong",
          deduplicated: false,
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const wrongDigestCapture = await wrongDigestCaptureClient.submitCapture({ captureId: "c1", scope: "/alpha", capturedAt: "2026-12-09T00:00:00Z", payload: { ok: 1 } });
    expect(!wrongDigestCapture.ok && wrongDigestCapture.delivery).toBe("unknown");

    // Midstream SSE socket reset surfaces sanitized CarrierTransportError without raw socket message.
    const sseBreakServer = createHttpServer((_incoming, outgoing) => {
      outgoing.writeHead(200, { "content-type": "text/event-stream", "transfer-encoding": "chunked" });
      outgoing.write("event: ready\ndata: {}\n\n");
      setTimeout(() => {
        outgoing.socket?.destroy(new Error("SENSITIVE_RAW_SOCKET_REASON"));
      }, 15);
    });
    await new Promise<void>((resolve) => sseBreakServer.listen(0, "127.0.0.1", resolve));
    const addr = sseBreakServer.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    const carrier = createDuplexCarrierFetch({
      connect: async () => connectTcp(addr.port, "127.0.0.1"),
    });
    try {
      const streamRes = await carrier.fetch(new Request("http://harness.local/remote/events", {
        method: "GET",
        headers: { accept: "text/event-stream" },
      }));
      const reader = streamRes.body!.getReader();
      await reader.read();
      const readError = await (async () => {
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) return undefined;
          }
        } catch (err) {
          return err as { code?: string; dispatched?: boolean; message?: string };
        }
      })();
      expect(readError?.code).toBe("CARRIER_STREAM_LOST");
      expect(readError?.dispatched).toBe(true);
      expect(readError?.message ?? "").not.toContain("SENSITIVE_RAW_SOCKET_REASON");
    } finally {
      carrier.close();
      await new Promise<void>((resolve, reject) => sseBreakServer.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

it("supports a capture-only door and read-only recovery of a scoped journal decision", async () => {
  const f = fixture();
  const binding = f.host.bindings.owner;
  const base = {
    bindingDigest: binding.manifest.bindingDigest,
    authenticateOwner: () => true, resolvePrincipal: () => "owner-1",
  };
  function mount(door: ReturnType<typeof createRemoteDoor>) {
    const server = createHarnessServer({
      app: "restarted", version: "1", binding, routes: door.routes,
      owner: { mode: "trusted-local", principal: "owner-1" }, context: () => {},
    });
    return createRemoteDoorClient({ app: server.app, fetch: server.fetch });
  }
  const monitor = createRemoteDoor({ ...base, onCapture: () => ({ received: true }) });
  const client = mount(monitor);
  expect(await client.presence()).toMatchObject({ ok: true });
  expect(await client.submitCapture({
    scope: "/repo", captureId: "capture", capturedAt: new Date().toISOString(), payload: "note",
  })).toMatchObject({ ok: true });
  expect(await client.getProposal("one")).toMatchObject({ ok: false, error: { code: "ROUTE_NOT_FOUND" } });
  expect(() => createRemoteDoor({ ...base, readControlStatus: () => undefined } as never)).toThrow("both");
  const proposal = f.door.createProposal({
    scope: "/repo", proposalId: "one", summary: "Save", action: "save", preview: {}, allowedPrincipals: ["owner-1"],
  });
  const decision = { proposalDigest: proposal.proposalDigest, decision: "approve" as const };
  const recorded = await f.client().decideProposal("one", decision);
  if (!recorded.ok) throw new Error("recording failed");
  const recovered = mount(createRemoteDoor({
    ...base, authorizeScope: (_, scope) => scope === "/repo",
    recordControlDecision: () => { throw new Error("readback must never record"); },
    recoverDecision: (id, scope) => scope === "/repo" && id !== "missing"
      ? { proposal, decisionReceipt: recorded.value } : undefined,
    readControlStatus: () => ({ applied: false }),
  }));
  expect(await recovered.getProposal("one", { scope: "/repo" })).toMatchObject({
    ok: true, value: { status: "decision-recorded", controlStatus: { applied: false } },
  });
  expect(await recovered.getProposal("different", { scope: "/repo" })).toMatchObject({ ok: false, delivery: "unknown" });
  expect(await recovered.getProposal("missing", { scope: "/repo" })).toMatchObject({ ok: false });
  expect(await recovered.getProposal("one", { scope: "/other" })).toMatchObject({ ok: false });
  expect(await recovered.decideProposal("one", decision, { scope: "/repo" })).toMatchObject({ ok: false });
  expect(f.decisionsRecorded()).toBe(1);
  expect(f.effects()).toBe(0);
});

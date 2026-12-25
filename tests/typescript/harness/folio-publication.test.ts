import { loopback } from "./helpers/loopback";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGrantRegistry, createHarnessServer, grantAccess } from "@foxworth/boundary/harness";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import { localTokenVerifier } from "../../../examples/harness/document-workspace/local-auth";

it("keeps publication approval outside authenticated MCP and pins the reviewed draft", async () => {
  const directory = await mkdtemp(join(tmpdir(), "folio-"));
  vi.stubEnv("BOUNDARY_FOLIO_DATA_DIR", directory);
  vi.stubEnv("BOUNDARY_FOLIO_PUBLICATIONS", join(directory, "publications.sqlite"));
  const { createFolioMcpEntry } = await import("../../../examples/harness/document-workspace/agent-entry");
  const { binding, publications } = await import("../../../examples/harness/document-workspace/boundary");
  const origin = await loopback(request => entry.fetch(request));
  const url = new URL("/mcp", origin);
  const entry = createFolioMcpEntry(localTokenVerifier(url), url);
  const clients: Client[] = [];
  async function connect(scope: string) {
    const client = new Client({ name: "folio-test", version: "1" }, { versionNegotiation: { mode: "auto" } });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: "Bearer folio-local-" + scope } },
    }));
    return client;
  }
  const alice = { session: "alice", canEdit: true, documentId: "doc-1" } as const;
  const doc = { id: "doc-1" };
  try {
    expect((await fetch(url)).status).toBe(401);
    const reader = await connect("read");
    expect((await reader.listTools()).tools.map(t => t.name).sort()).toEqual(["getDocument", "publicationStatus"]);
    const foreign = await connect("foreign");
    expect((await foreign.callTool({ name: "getDocument", arguments: doc })).isError).toBe(true);
    const editor = await connect("draft");
    expect((await editor.listTools()).tools.map(t => t.name).sort()).toEqual(["getDocument", "publicationStatus", "requestPublish", "saveDraft"]);
    const save = (expectedRevision: number, body: string) => editor.callTool({
      name: "saveDraft", arguments: { ...doc, expectedRevision, title: "Launch", body },
    });
    expect((await save(1, "Reviewed")).isError).toBeFalsy();
    const request = await editor.callTool({ name: "requestPublish", arguments: { ...doc, expectedRevision: 2 } });
    expect(request.structuredContent).toMatchObject({ mode: "request", result: { kind: "proposed" } });

    // The embedded reader in the README uses the editor's Binding with a narrower grant.
    const grants = createGrantRegistry({ manifest: binding.manifest });
    const { grant } = await grants.createGrant({
      label: "Publication monitor",
      interactions: ["documents.publicationStatus"],
      modes: ["direct"],
    });
    const server = createHarnessServer({
      app: "folio", version: "1.0.0", binding,
      access: grantAccess(grants),
      context: () => ({
        session: "alice", documentId: "doc-1", canEdit: false,
      } as const),
    });
    const client = server.createClient({ token: grant.token });
    const catalog = await client.listAll();
    const progress = await client.invoke("publicationStatus", { id: "doc-1" });

    expect(catalog).toMatchObject({
      ok: true, value: { operations: [{ name: "publicationStatus", modes: ["direct"] }] },
    });
    expect(progress).toMatchObject({
      ok: true, value: { published: null, proposals: [{ state: "needs-review", revision: 2, body: "Reviewed" }] },
    });
    expect(await client.invoke("get", doc)).toMatchObject({
      ok: false, delivery: "not_started", error: { code: "GRANT_SCOPE_DENIED" },
    });
    const pending = await publications.view(alice);
    expect(pending.published).toBeNull();
    const proposal = pending.proposals[0]!;
    expect(proposal).toMatchObject({ state: "needs-review", requestedBy: "folio-editor:for:alice", body: "Reviewed" });
    await expect(publications.review(proposal.id, "wrong", alice)).rejects.toThrow(/no longer matches/);
    await expect(publications.review(proposal.id, proposal.digest, {
      ...alice, delegation: { executor: "folio-editor", delegator: "alice", workspace: "folio", mayDraft: true },
    })).rejects.toThrow(/Only Alice/);
    expect((await save(2, "Later")).isError).toBeFalsy();
    await expect(publications.review(proposal.id, proposal.digest, alice)).rejects.toThrow(/saved draft changed/);
    expect((await publications.view(alice)).published).toBeNull();
    await editor.callTool({ name: "requestPublish", arguments: { ...doc, expectedRevision: 3 } });
    const fresh = (await publications.view(alice)).proposals.find(p => p.revision === 3)!;
    await expect(publications.review(fresh.id, fresh.digest, { ...alice, session: "bob", canEdit: false })).rejects.toThrow(/Only Alice/);
    const approved = await publications.review(fresh.id, fresh.digest, alice);
    const replay = await publications.review(fresh.id, fresh.digest, alice);
    expect(replay).toEqual(approved);
    expect(replay.proposals.filter(p => p.state === "completed")).toHaveLength(1);
    expect(await client.invoke("publicationStatus", doc)).toMatchObject({ ok: true, value: approved });
    grants.revokeGrant(grant.grantId);
    expect(await client.invoke("publicationStatus", doc)).toMatchObject({
      ok: false, delivery: "not_started", error: { code: "GRANT_STALE_OR_REVOKED" },
    });
    const status = await reader.callTool({ name: "publicationStatus", arguments: doc });
    expect(JSON.stringify(status)).not.toMatch(/lease|grantId|approvalId/i);
    expect(status.structuredContent).toMatchObject({ result: { value: {
      published: { revision: 3, body: "Later" }, proposals: expect.arrayContaining([expect.objectContaining({ state: "completed", revision: 3 })]),
    } } });
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await entry.close();
    publications.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

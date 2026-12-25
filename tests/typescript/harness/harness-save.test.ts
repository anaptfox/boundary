import { piTools } from "../../../examples/harness/pi/tools";
import { expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  admitAll, b, bindProjection, compileInteractions, defineInteraction, implementInteractions,
  installInteractions, projectInteractions, type InteractionInstallation,
} from "@foxworth/boundary";
import { createGrantRegistry, createHarnessServer, grantAccess, ownerAccess, createTokenOwnerAuth, type ServerFetch } from "../../../packages/harness/core";
import { createHarnessMcpHandler } from "../../../packages/harness/mcp";
import { runHarnessCli } from "../../../packages/harness/node";
import { createTestRequestContribution } from "./helpers/request-fixture";

async function records() {
  let revision = 0;
  let revoke = false;
  const defs = {
    save: defineInteraction({
      id: "records.save", summary: "Save a record", input: b.object({ title: b.string() }),
      output: b.object({ revision: b.number() }), reads: [], changes: ["records"],
    }),
  };
  const compiled = compileInteractions(defs);
  let installed: InteractionInstallation<void>;
  const requests = createTestRequestContribution<typeof defs, "save", void>({
    compiled, alias: "save", handle: compiled.handles.save, getInstallation: () => installed,
    executionRealizationId: "records:save:direct", preview: input => ({ proposed: input }),
  });
  const { installation } = installInteractions<typeof defs, void>(compiled, {
    installationId: "installation:records:test", requests,
    implementations: implementInteractions<typeof defs, void>(defs, {
      save: () => ({ revision: ++revision }),
    }),
    realizationIds: { save: { direct: "records:save:direct", request: "records:save:request" } },
  });
  installed = installation;
  const bound = bindProjection(projectInteractions(compiled, {
    save: { interaction: compiled.handles.save, modes: ["direct", "request"] },
  }), installation, { admit: admitAll });
  if (bound.status !== "bound") throw new Error("binding failed");
  const grants = createGrantRegistry({ manifest: bound.binding.manifest });
  const { grant } = await grants.createGrant({ label: "Guest", interactions: ["records.save"], modes: ["request"] });
  const { grant: writer } = await grants.createGrant({ label: "Writer", interactions: ["records.save"], modes: ["direct"] });
  const server = createHarnessServer({
    app: "records", version: "1", binding: bound.binding,
    access: [ownerAccess(createTokenOwnerAuth("owner", "author")), grantAccess(grants)],
    context: () => { if (revoke) grants.revokeGrant(writer.grantId); },
    discovery: { names: { save: "records_save" } },
  });
  return { server, manifest: bound.binding.manifest, grant, writer, revision: () => revision, revokeDuringContext: () => { revoke = true; } };
}

const input = { title: "Draft" };

it("selects a scoped mode consistently and rechecks before dispatch", async () => {
  const f = await records();
  const owner = f.server.createClient({ token: "owner" });
  const guest = f.server.createClient({ token: f.grant.token });
  const writer = f.server.createClient({ token: f.writer.token });
  expect(await owner.invoke("save", input)).toMatchObject({ error: { code: "MODE_REQUIRED" } });
  for (const mode of [null, "req", false]) {
    const result = await f.server.fetch(new Request("http://records/invoke", {
      method: "POST", headers: { authorization: "Bearer owner" },
      body: JSON.stringify({ operation: "records.save", input, mode }),
    }));
    expect(await result.json()).toMatchObject({ delivery: "not_started", error: { code: "INVALID_MODE" } });
  }
  expect(await guest.describe("save")).toMatchObject({ value: {
    modes: ["request"], request: { controlDigest: expect.any(String), previewSchema: { type: "object" } },
  } });
  const direct = await writer.describe("save");
  expect(direct.ok && direct.value.request).toBeUndefined();
  expect(await guest.invoke("records.save", input)).toMatchObject({
    delivery: "awaiting_confirmation", value: { preview: { proposed: input } },
  });
  expect(await guest.invoke("save", input, { mode: "direct" })).toMatchObject({ ok: false });
  f.revokeDuringContext();
  expect(await writer.invoke("save", input)).toMatchObject({ ok: false, delivery: "not_started" });
  expect(f.revision()).toBe(0);
});

it("keeps CLI outcomes visible, including a lost reply after one write", async () => {
  const f = await records();
  async function run(args: string[], fetch: ServerFetch = f.server.fetch) {
    let text = "";
    const result = await runHarnessCli(["records.save", "--title", "Draft", "--request-id", "save1", ...args], {
      app: "records", fetch, token: "owner", stdout: { write(chunk: unknown) { text += chunk; return true; } },
    });
    return { ...result, text };
  }
  expect(JSON.parse((await run(["--mode", "typo"])).text).error.code).toBe("INVALID_MODE");
  expect(JSON.parse((await run([])).text).error.code).toBe("MODE_REQUIRED");
  expect((await run(["--mode", "request", "--no-json"])).text).toContain("awaiting_confirmation · save1");
  expect(f.revision()).toBe(0);
  const lost = await run(["--mode", "direct"], async request => {
    await f.server.fetch(request);
    throw new Error("lost");
  });
  expect(lost.exitCode).toBe(1);
  expect(JSON.parse(lost.text)).toMatchObject({ requestId: "save1", delivery: "unknown" });
  expect(f.revision()).toBe(1);
});

it("renders review and commit distinctly for known and progressive MCP", async () => {
  const f = await records();
  const handler = createHarnessMcpHandler({ server: f.server, name: "records", version: "1", progressive: true });
  const client = new Client({ name: "records-client", version: "1" }, { versionNegotiation: { mode: "auto" } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("http://records/mcp"), {
      requestInit: { headers: { authorization: "Bearer owner" } },
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }));
    const missing = await client.callTool({ name: "harness_invoke", arguments: { operation: "save", input } });
    expect(missing.structuredContent).toMatchObject({ error: { code: "MODE_REQUIRED" } });
    const request = await client.callTool({ name: "records_save_request", arguments: input });
    expect(request.content).toMatchObject([{ text: expect.stringContaining("awaiting_confirmation") }]);
    expect(f.revision()).toBe(0);
    const write = await client.callTool({ name: "harness_invoke", arguments: { operation: "save", mode: "direct", input } });
    expect(write.structuredContent).toMatchObject({ delivery: "committed", value: { revision: 1 } });
    expect(f.revision()).toBe(1);
  } finally {
    await client.close();
    await handler.close();
  }
});

it("correlates identical Pi calls in reverse completion order and retires disposed tools", async () => {
  const { server } = await records();
  const { createHarnessClient } = await import("../../../packages/harness/core");
  const pending: Array<() => void> = [];
  const client = createHarnessClient({
    app: server.app, token: "owner",
    fetch: async request => {
      await new Promise<void>(resolve => { pending.push(resolve); });
      return server.fetch(request);
    },
  });
  const tools = piTools(server.discovery, client);
  const save = tools.customTools.find(t => t.name === "records_save_direct")!;
  const updates: string[] = [];
  const run = (id: string) => save.execute(id, input, undefined, event => updates.push(event.details.requestId));
  const a = run("a");
  const b = run("b");
  pending[1]!();
  const second = await b;
  pending[0]!();
  const first = await a;
  expect(second.details).toMatchObject({ toolCallId: "b", requestId: updates[1], envelope: { value: { revision: 1 } } });
  expect(first.details).toMatchObject({ toolCallId: "a", requestId: updates[0], envelope: { value: { revision: 2 } } });
  expect(updates[0]).not.toBe(updates[1]);
  await expect(save.execute("aborted", input, AbortSignal.abort())).rejects.toThrow();
  const late = run("late");
  tools.dispose();
  pending[2]!();
  await expect(late).rejects.toThrow();
  await expect(run("disposed")).rejects.toThrow();
  expect(pending).toHaveLength(3);
});

it("requires request-only grants for reviewed operations with a Control contribution", async () => {
  const { manifest } = await records();
  const grants = createGrantRegistry({ manifest, confirmFirst: ["records.save"] });
  const input = { label: "reviewer", interactions: ["records.save"] };
  await expect(grants.createGrant(input)).rejects.toThrow("request-only");
  const { grant } = await grants.createGrant({ ...input, modes: ["request"] });
  expect(grants.authorizeGrant({
    token: grant.token, interactionId: "records.save", mode: "request",
  }).ok).toBe(true);
  expect(grants.authorizeGrant({
    token: grant.token, interactionId: "records.save", mode: "direct",
  }).ok).toBe(false);
});

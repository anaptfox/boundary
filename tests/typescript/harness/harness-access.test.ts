import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { createHandoffInvocation } from "@foxworth/boundary/handoff";
import { describe, expect, it } from "vitest";
import {
  bearerTokenFrom,
  createGrantRegistry,
  createHarnessServer,
  createRemoteDoor,
  createRemoteDoorClient,
  createTokenOwnerAuth,
  errorEnvelope,
  grantAccess,
  ownerAccess,
  trustedLocalAccess,
  type CreateHarnessServerOptions,
  type HarnessAccess,
  type HarnessAccessResolver,
} from "../../../packages/harness/core";

const read = defineInteraction({ id: "ship.read", output: b.string(), reads: ["ship"], changes: [] });
const steer = defineInteraction({ id: "ship.steer", output: b.string(), reads: [], changes: ["ship"] });
const scuttle = defineInteraction({ id: "ship.scuttle", output: b.string(), reads: [], changes: ["ship"] });

const ran: string[] = [];
const host = createHost({ read, steer, scuttle }, {
  installationId: "installation:ship", realizationVersion: "1",
  handlers: {
    read: () => { ran.push("read"); return "read"; },
    steer: () => { ran.push("steer"); return "steer"; },
    scuttle: () => { ran.push("scuttle"); return "scuttle"; },
  },
  callers: {
    reader: { direct: ["read"], admit: () => true },
    pilot: { direct: ["steer"], admit: () => true },
    all: { direct: ["read", "steer", "scuttle"], admit: () => true },
  },
});
const { reader, pilot, all } = host.bindings;

/** Resolve a bearer token by looking it up, as a host with sessions would. */
const lookup = (sessions: Map<string, HarnessAccess>): HarnessAccessResolver =>
  ({ request }) => sessions.get(bearerTokenFrom(request) ?? "") ?? null;

function serve(options: Partial<CreateHarnessServerOptions<any>> & Pick<CreateHarnessServerOptions, "access">) {
  ran.length = 0;
  const server = createHarnessServer({ app: "ship", version: "1", context: () => undefined, ...options });
  const send = async (path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await server.fetch(new Request(`http://ship.local${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: await response.json() as any };
  };
  return { server, send, invoke: (operation: string, token?: string) => send("/invoke", token, { operation }) };
}

const session = (principal: string, binding: typeof all | typeof reader | typeof pilot, authority?: string): HarnessAccess =>
  ({ kind: "scoped", principal, binding, authority });

describe("per-caller access", () => {
  it("shows and runs only the operations in each caller's own Binding", async () => {
    const { server, send, invoke } = serve({
      access: lookup(new Map([["alice", session("alice", reader)], ["bob", session("bob", pilot)]])),
    });
    for (const [token, own, other, binding] of [
      ["alice", "ship.read", "ship.steer", reader], ["bob", "ship.steer", "ship.read", pilot],
    ] as const) {
      const listed = await send("/discovery?all=true", token);
      expect(listed.body.value.bindingDigest).toBe(binding.manifest.bindingDigest);
      expect(JSON.stringify(listed.body)).toContain(own);
      expect(JSON.stringify(listed.body)).not.toContain(other);
      expect((await send(`/discovery/${other}`, token)).status).toBe(404);
      expect((await invoke(own, token)).status).toBe(200);
      expect(await invoke(other, token)).toMatchObject({ status: 404, body: { delivery: "not_started" } });
      const manifest = await send("/protocol/manifest", token);
      expect(JSON.stringify(manifest.body)).toContain(own);
      expect(JSON.stringify(manifest.body)).not.toContain(other);
    }
    expect(ran).toEqual(["read", "steer"]);
    expect(server.discovery).toBeUndefined();
    expect(server.health()).not.toHaveProperty("bindingDigest");
  });

  it("pins each caller to their own Binding digest", async () => {
    const { server } = serve({
      binding: all,
      access: lookup(new Map([["alice", session("alice", reader)]])),
    });
    const pinned = (digest: string) => server.createClient({ token: "alice", expectedBindingDigest: digest as never });
    expect(await pinned(reader.manifest.bindingDigest).invoke("ship.read")).toMatchObject({ ok: true });
    expect(await pinned(all.manifest.bindingDigest).invoke("ship.read")).toMatchObject({
      ok: false, delivery: "not_started", error: { code: "BINDING_DIGEST_MISMATCH" },
    });
    expect(ran).toEqual(["read"]);
  });

  it("uses each caller's own names without exposing owner-only operations", async () => {
    const { send, invoke } = serve({
      discovery: { names: { "ship.scuttle": "destroy" }, ownerOnly: ["destroy"] },
      access: lookup(new Map([
        ["crew", { kind: "scoped", principal: "crew", binding: all, discovery: { names: { "ship.scuttle": "tidy" } } }],
        ["captain", { kind: "owner", principal: "captain", binding: all }],
      ])),
    });
    expect(JSON.stringify((await send("/discovery?all=true&includeOwnerOnly=true", "crew")).body)).not.toContain("scuttle");
    for (const name of ["tidy", "ship.scuttle"]) {
      expect(await invoke(name, "crew")).toMatchObject({ status: 403, body: { error: { code: "OWNER_ONLY_INTERACTION" } } });
    }
    const manifest = await send("/protocol/manifest", "crew");
    expect(manifest).toMatchObject({ status: 403, body: { error: { code: "PROTOCOL_REQUIRES_NARROWED_BINDING" } } });
    expect(ran).toEqual([]);
    expect((await invoke("destroy", "captain")).status).toBe(200);
  });
});

it("keeps an operation owner-only under a different alias in a caller's Binding", async () => {
  const renamed = createHost({ tidy: scuttle }, {
    installationId: "installation:ship", realizationVersion: "1",
    handlers: { tidy: () => { ran.push("scuttle"); return "scuttle"; } },
    callers: { crew: { direct: ["tidy"], admit: () => true } },
  });
  const { send, invoke } = serve({
    binding: all, discovery: { ownerOnly: ["scuttle"] },
    access: () => ({ kind: "scoped", principal: "crew", binding: renamed.bindings.crew }),
  });
  expect((await send("/discovery?all=true")).body.value.operations).toEqual([]);
  expect((await invoke("tidy")).status).toBe(403);
  expect(ran).toEqual([]);
});

it("refuses scoped callers at the remote door, which cannot revalidate them", async () => {
  const door = createRemoteDoor({
    bindingDigest: reader.manifest.bindingDigest, authenticateOwner: () => true,
    resolvePrincipal: () => "crew", onCapture: () => ({ saved: true }),
  });
  const { server } = serve({ binding: reader, access: () => session("crew", reader), routes: door.routes });
  const client = createRemoteDoorClient({ app: "ship", fetch: server.fetch });
  expect(await client.submitCapture({
    scope: "/repo", captureId: "c", capturedAt: new Date().toISOString(), payload: "note",
  })).toMatchObject({ ok: false, error: { code: "REMOTE_CALLER_UNSUPPORTED" } });
});

describe("access re-check before dispatch", () => {
  const changes: [string, HarnessAccess, HarnessAccess | null][] = [
    ["an owner signs out", { kind: "owner", principal: "a", binding: reader }, null],
    ["a session ends", session("a", reader, "s1"), null],
    ["a session is replaced", session("a", reader, "s1"), session("a", reader, "s2")],
    ["the principal changes", session("a", reader), session("b", reader)],
    ["the Binding changes", session("a", reader), session("a", all)],
    ["an owner is demoted", { kind: "owner", principal: "a", binding: reader }, session("a", reader)],
  ];
  it.each(changes)("stops /invoke and /protocol when %s", async (_name, before, after) => {
    const sessions = new Map<string, HarnessAccess>();
    const { send, invoke } = serve({
      access: lookup(sessions),
      context: () => { if (after) sessions.set("t", after); else sessions.delete("t"); },
    });
    sessions.set("t", before);
    expect(await invoke("ship.read", "t")).toMatchObject({ status: 401, body: { delivery: "not_started" } });
    sessions.set("t", before);
    const invocation = await createHandoffInvocation(reader.manifest, "ship.read", "direct", null);
    expect(await send("/protocol/invoke", "t", invocation)).toMatchObject({ status: 401, body: { delivery: "not_started" } });
    expect(ran).toEqual([]);
  });

  it("runs /protocol when access still holds", async () => {
    const { send } = serve({ access: lookup(new Map([["t", session("a", reader)]])) });
    const invocation = await createHandoffInvocation(reader.manifest, "ship.read", "direct", null);
    expect((await send("/protocol/invoke", "t", invocation)).status).toBe(200);
    expect(ran).toEqual(["read"]);
  });

  it("stops a grant revoked while the context is built", async () => {
    const grants = createGrantRegistry({ manifest: reader.manifest });
    const { grant } = await grants.createGrant({ label: "g", interactions: ["ship.read"], modes: ["direct"] });
    const { invoke } = serve({
      binding: reader, access: grantAccess(grants), context: () => { grants.revokeGrant(grant.grantId); },
    });
    const reply = await invoke("ship.read", grant.token);
    expect(reply.body).toMatchObject({ ok: false, delivery: "not_started" });
    expect(ran).toEqual([]);
  });

  it("keeps a grant inside its location", async () => {
    const grants = createGrantRegistry({ manifest: reader.manifest });
    const { grant } = await grants.createGrant({
      label: "g", interactions: ["ship.read"], modes: ["direct"], scope: { locations: ["/a"] },
    });
    const { server } = serve({ binding: reader, access: grantAccess(grants) });
    const at = (location: string) => server.createClient({ token: grant.token, location }).invoke("ship.read");
    expect(await at("/b")).toMatchObject({ ok: false, error: { code: "GRANT_LOCATION_DENIED" } });
    expect(await at("/a")).toMatchObject({ ok: true });
    expect(ran).toEqual(["read"]);
  });
});

describe("resolver outcomes", () => {
  const owner = ownerAccess(createTokenOwnerAuth("root", "root"));

  it("tries resolvers in order until one accepts", async () => {
    const { invoke } = serve({ binding: all, access: [owner, lookup(new Map([["t", session("t", reader)]]))] });
    expect((await invoke("ship.steer", "root")).status).toBe(200);
    expect((await invoke("ship.read", "t")).status).toBe(200);
    expect((await invoke("ship.read", "nobody")).status).toBe(401);
  });

  it("stops at a refusal", async () => {
    const refusal = errorEnvelope({
      code: "SESSION_EXPIRED", disposition: "policy_deny", message: "Sign in again.", retry: "refresh",
    }, { delivery: "not_started" });
    const { invoke } = serve({ binding: all, access: [() => refusal, trustedLocalAccess("local")] });
    expect((await invoke("ship.read")).body).toMatchObject({ ok: false, error: { code: "SESSION_EXPIRED" } });
    expect(ran).toEqual([]);
  });

  const faults: [string, HarnessAccessResolver][] = [
    ["throws", () => { throw new Error("db password hunter2"); }],
    ["omits a scoped caller's Binding", () => ({ kind: "scoped", principal: "a" }) as never],
    ["returns an unknown kind", () => ({ kind: "admin", principal: "a" }) as never],
  ];
  it.each(faults)("refuses everything, without trying the next resolver, when one %s", async (_name, broken) => {
    const { send, invoke } = serve({ binding: all, access: [broken, trustedLocalAccess("local")] });
    for (const reply of [await invoke("ship.read"), await send("/discovery"), await send("/protocol/manifest")]) {
      expect(reply).toMatchObject({ status: 500, body: { ok: false, delivery: "not_started", error: { code: "ACCESS_UNAVAILABLE" } } });
      expect(JSON.stringify(reply)).not.toContain("hunter2");
    }
    expect(ran).toEqual([]);
  });

  it("treats a blank principal as nobody", async () => {
    const { invoke } = serve({ access: () => session("  ", reader) });
    expect((await invoke("ship.read")).status).toBe(401);
  });

  it("has no default access", () => {
    for (const access of [undefined, [], [null], { mode: "authenticated" }]) {
      expect(() => serve({ binding: all, access: access as never })).toThrow("requires an access resolver");
    }
  });
});

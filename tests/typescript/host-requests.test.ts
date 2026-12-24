import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { b, CreateHostError, createHost, createModuleHost, defineInteraction, defineModule } from "@foxworth/boundary";
import { portableSchema, type JsonSchema } from "@foxworth/boundary/program";

type Actor = Readonly<{ id: string }>;
const Note = b.object({ text: b.string() });
const Ticket = b.object({ ticket: b.string() });
const definitions = {
  read: defineInteraction({ id: "notes.read", output: b.string(), reads: ["notes"], changes: [] }),
  save: defineInteraction({ id: "notes.save", input: Note, output: Note, reads: [], changes: ["notes"] }),
} as const;
const digestOf = (manifest: { interactions: readonly { alias: string; mode: string; request?: { controlDigest: string } }[] }, alias: string) =>
  manifest.interactions.find((item) => item.alias === alias && item.mode === "request")?.request?.controlDigest;

function notes(options: { realizationVersion?: string; previewSchema?: JsonSchema; controlDigest?: `sha256:${string}` } = {}) {
  const saved: string[] = [];
  const queue: { text: string; by: string }[] = [];
  let open = true;
  const host = createHost(definitions, {
    installationId: "notes:1",
    realizationVersion: options.realizationVersion ?? "v1",
    handlers: {
      read: (_actor: Actor) => saved.join(","),
      save: (input, _actor: Actor) => { saved.push(input.text); return input; },
    },
    requests: {
      save: {
        previewSchema: options.previewSchema ?? Ticket,
        ...(options.controlDigest === undefined ? {} : { controlDigest: options.controlDigest }),
        request: (input, actor: Actor) => {
          queue.push({ text: input.text, by: actor.id });
          return { ticket: `ticket-${queue.length}` };
        },
      },
    },
    callers: {
      owner: { direct: ["read", "save"], admit: () => true },
      agent: { direct: ["read"], request: ["save"], admit: (actor) => open && actor.id === "agent" },
      both: { direct: ["save"], request: ["save"], admit: () => true },
    },
  });
  return { host, saved, queue, close: () => { open = false; } };
}

describe("host requests", () => {
  it("records an agent's request without running the handler", async () => {
    const { host, saved, queue } = notes();
    const caller = host.bindings.agent.connect();
    const handles = host.projections.agent.handles;
    await expect(caller.request(handles.save, { text: "hi" }, { id: "agent" })).resolves.toEqual({ ticket: "ticket-1" });
    expect(queue).toEqual([{ text: "hi", by: "agent" }]);
    expect(saved).toEqual([]);
    expect(Object.keys(host.callers.agent)).toEqual(["read"]);
    await expect(host.callers.owner.save({ text: "done" }, { id: "owner" })).resolves.toEqual({ text: "done" });
    expect(saved).toEqual(["done"]);
  });

  it("does not let a request-only caller run the operation", async () => {
    const { host, saved } = notes();
    const caller = host.bindings.agent.connect();
    for (const handle of [host.projections.agent.handles.save, host.projections.owner.handles.save]) {
      await expect(Reflect.apply(caller.call, caller, [handle, { text: "sneak" }, { id: "agent" }]))
        .rejects.toMatchObject({ certainty: "not-started" });
    }
    expect(saved).toEqual([]);
    expect(host.bindings.agent.manifest.interactions.map((item) => `${item.alias}:${item.mode}`)).toEqual(["read:direct", "save:request"]);
    expect(host.bindings.both.manifest.interactions.map((item) => `${item.alias}:${item.mode}`)).toEqual(["save:direct", "save:request"]);
  });

  it("checks admission, input, and revocation before recording anything", async () => {
    const { host, queue, close } = notes();
    const caller = host.bindings.agent.connect();
    const { save } = host.projections.agent.handles;
    await expect(caller.request(save, { text: "hi" }, { id: "stranger" })).rejects.toMatchObject({ cause: "denied" });
    await expect(caller.request(save, { text: 4 } as never, { id: "agent" })).rejects.toMatchObject({ certainty: "not-started" });
    close();
    await expect(caller.request(save, { text: "hi" }, { id: "agent" })).rejects.toMatchObject({ cause: "denied" });
    host.installationController.revoke();
    await expect(host.bindings.both.connect().request(host.projections.both.handles.save, { text: "hi" }, { id: "agent" }))
      .rejects.toMatchObject({ cause: "revoked" });
    expect(queue).toEqual([]);
  });

  it("refuses a reply that does not match its preview schema", async () => {
    const { host } = notes({ previewSchema: b.object({ other: b.string() }) });
    await expect(host.bindings.agent.connect().request(host.projections.agent.handles.save, { text: "hi" }, { id: "agent" }))
      .rejects.toBeDefined();
  });

  it("changes the digest with the version and preview schema, and keeps a supplied one", () => {
    const base = digestOf(notes().host.bindings.agent.manifest, "save");
    expect(base).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(digestOf(notes().host.bindings.agent.manifest, "save")).toBe(base);
    expect(digestOf(notes({ realizationVersion: "v2" }).host.bindings.agent.manifest, "save")).not.toBe(base);
    expect(digestOf(notes({ previewSchema: b.string() }).host.bindings.agent.manifest, "save")).not.toBe(base);
    const controlDigest = `sha256:${"a".repeat(64)}` as const;
    expect(digestOf(notes({ controlDigest }).host.bindings.agent.manifest, "save")).toBe(controlDigest);
  });

  it("lets an operation be request-only, and refuses to offer it directly", () => {
    const build = (direct: readonly ("read" | "save")[]) => createHost(definitions, {
      installationId: "notes:request-only", realizationVersion: "v1",
      handlers: { read: () => "" },
      requests: { save: { previewSchema: Ticket, request: () => ({ ticket: "1" }) } },
      callers: { agent: { direct, request: ["save"], admit: () => true } },
    });
    expect(build([]).bindings.agent.manifest.interactions.map((item) => item.mode)).toEqual(["request"]);
    expect(() => build(["save"])).toThrow(CreateHostError);
  });

  it("refuses incomplete, unknown, and malformed request configuration", () => {
    const build = (overrides: Record<string, unknown>) => () => createHost(definitions, {
      installationId: "notes:bad", realizationVersion: "v1",
      handlers: { read: () => "", save: (input: unknown) => input },
      requests: { save: { previewSchema: Ticket, request: () => ({ ticket: "1" }) } },
      callers: { agent: { direct: ["read"], request: ["save"], admit: () => true } },
      ...overrides,
    } as never);
    expect(build({})).not.toThrow();
    expect(build({ handlers: { read: () => "" }, requests: {} })).toThrow("save needs a handler or a request function");
    expect(build({ requests: { erase: { previewSchema: Ticket, request: () => null } } })).toThrow("requests contains unknown interaction alias erase");
    expect(build({ requests: { save: null } })).toThrow("requests.save must be an object");
    expect(build({ requests: { save: { previewSchema: Ticket } } })).toThrow("requests.save.request must be a function");
    expect(build({ requests: { save: { request: () => null } } })).toThrow("requests.save.previewSchema");
    expect(build({ requests: { save: { previewSchema: { type: "nope" }, request: () => null } } })).toThrow("requests.save.previewSchema");
    expect(build({ requests: undefined })).toThrow(CreateHostError);
    expect(build({ callers: { agent: { direct: [], request: ["erase"], admit: () => true } } })).toThrow(CreateHostError);
    expect(build({ callers: { agent: { direct: [], request: ["save", "save"], admit: () => true } } })).toThrow(CreateHostError);
  });

  it("works the same way for modules", async () => {
    const module = defineModule(definitions);
    const host = createModuleHost({
      installationId: "notes:modules", realizationVersion: "v1",
      modules: {
        notes: module.install<Actor>({
          handlers: { read: () => "" },
          requests: { save: { previewSchema: Ticket, request: (input, actor) => ({ ticket: `${actor.id}:${input.text}` }) } },
        }),
      },
      callers: { agent: { select: { notes: module.select({ request: ["save"] }) }, admit: () => true } },
    });
    await expect(host.connect("agent", { id: "agent" }).notes.request.save({ text: "hi" }))
      .resolves.toMatchObject({ kind: "proposed", proposal: { ticket: "agent:hi" } });
  });

  it("derives the digests in the shared vector", () => {
    const read = (name: string) => JSON.parse(readFileSync(new URL(`../conformance/v1/${name}`, import.meta.url), "utf8"));
    const vector = read("host-request.json");
    const { interaction } = read("host-lifecycle.json");
    const definition = defineInteraction({
      id: interaction.id,
      input: portableSchema(interaction.inputSchema),
      output: portableSchema(interaction.outputSchema),
      reads: interaction.reads, changes: interaction.changes,
    });
    expect(vector.cases).toHaveLength(4);
    for (const { name, realizationId, previewSchema, requestDigest } of vector.cases) {
      const host = createHost({ create: definition }, {
        installationId: "todos:vector", realizationVersion: realizationId.split(":").at(-1),
        handlers: {},
        requests: { create: { previewSchema, request: () => ({ id: "1" }) } },
        callers: { agent: { direct: [], request: ["create"], admit: () => true } },
      });
      const entry = host.bindings.agent.manifest.interactions[0]!;
      expect(entry).toMatchObject({ realizationId, actualContractDigest: vector.interaction.contractDigest });
      expect(entry.request?.controlDigest, name).toBe(requestDigest);
    }
  });
});

import { compositionTransport } from "./composition-transport";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  bindProjection, compileInteractions, defineInteraction, implementInteractions,
  installInteractions, pickProjection, projectAllDirect, projectInteractions,
  directRealizationIds,
  presentProjection,
} from "../../packages/core/host/index";
import { portableSchema, validateInvocationObservation } from "../../packages/core/program/index";
import { createProjectionClient } from "../../packages/callers/client/client";
import { createProtocolHandler } from "../../packages/adapters/http/protocol";
import { pinProjectionReferences } from "../../packages/callers/client/client";
import { renderHostArtifacts } from "../../packages/core/host/build/index";
import { stripTypeScriptTypes } from "node:module";
import { invalidateReadsForChange, createInteractionCacheScope, createInvocationState, mountRead, invalidateReadsForObservation, watchInteraction } from "../../packages/callers/client/index";
import type { InvocationObservation } from "../../packages/core/program/index";

const laws = JSON.parse(readFileSync(new URL("../conformance/v1/composition.json", import.meta.url), "utf8"));
const output = portableSchema<string>({ type: "string" });
const interactions = { inspect: defineInteraction({ id: "notebook.inspect", output }) };

describe("interaction composition through public callers", () => {
  it("validates shared observation evidence and rejects contradictory or payload-bearing records", () => {
    expect(validateInvocationObservation(laws.observation)).toEqual(laws.observation);
    expect(validateInvocationObservation(laws.scopedObservation)).toEqual(laws.scopedObservation);
    expect(() => validateInvocationObservation({ ...laws.observation, certainty: "completed" })).toThrow();
    expect(() => validateInvocationObservation({ ...laws.observation, input: "secret" })).toThrow();
    expect(() => validateInvocationObservation({ ...laws.scopedObservation, scopedChanges: [""] })).toThrow();
    expect(() => validateInvocationObservation({ ...laws.scopedObservation, scopedReads: [123] })).toThrow();
    expect(Object.isFrozen(validateInvocationObservation(laws.observation).changes)).toBe(true);
  });
  it("emits scoped footprints on observations and narrows mounted read invalidation without query-shape analysis", async () => {
    const orgInput = portableSchema<{ orgId: string }>({
      type: "object", properties: { orgId: { type: "string" } }, required: ["orgId"], additionalProperties: false,
    });
    const syncInput = portableSchema<{ specId: string; orgId: string }>({
      type: "object", properties: { specId: { type: "string" }, orgId: { type: "string" } }, required: ["specId", "orgId"], additionalProperties: false,
    });
    const definitions = {
      listByOrg: defineInteraction({ id: "specs.listByOrg", input: orgInput, output, reads: ["specs:org:{input.orgId}"] }),
      listAll: defineInteraction({ id: "specs.listAll", output, reads: ["specs"] }),
      billing: defineInteraction({ id: "billing.summary", output, reads: ["billing"] }),
      sync: defineInteraction({
        id: "specs.sync", input: syncInput, output,
        reads: ["specs:{input.specId}"], changes: ["specs:{input.specId}", "specs:org:{input.orgId}"],
      }),
      bulkRebuild: defineInteraction({ id: "specs.bulkRebuild", output, changes: ["specs"] }),
    };
    const compiled = compileInteractions(definitions);
    const all = projectAllDirect(compiled);
    let version = 1;
    const written: string[] = [];
    const counts = { org1: 0, org2: 0, all: 0, billing: 0, unscoped: 0 };
    const installed = installInteractions(compiled, {
      installationId: "scoped:specs:1",
      realizationIds: directRealizationIds(compiled, "release-1"),
      implementations: implementInteractions(definitions, {
        listByOrg: ({ orgId }) => {
          if (orgId === "org-1") counts.org1 += 1;
          else counts.org2 += 1;
          return `${orgId}:v${version}`;
        },
        listAll: () => { counts.all += 1; return `all:v${version}`; },
        billing: () => { counts.billing += 1; return "pro"; },
        sync: ({ orgId }) => { written.push(orgId); version += 1; return "synced"; },
        bulkRebuild: () => { version += 1; return "rebuilt"; },
      }),
    });
    const scope = createInteractionCacheScope();
    const seen: InvocationObservation[] = [];
    const bound = bindProjection(all, installed.installation, {
      admit: () => ({ decision: "allow" }),
      observation: {
        publish: async (event) => {
          seen.push(event);
          await invalidateReadsForObservation(event, scope);
        },
      },
    });
    if (bound.status !== "bound") throw new Error("did not bind");
    const handler = createProtocolHandler({ binding: bound.binding, path: "/boundary", context: () => undefined });
    const client = createProjectionClient(await compositionTransport((request) => handler(request)));

    const liveOrg1 = watchInteraction(client, all.handles.listByOrg, { orgId: "org-1" }, { scope });
    const liveOrg2 = watchInteraction(client, all.handles.listByOrg, { orgId: "org-2" }, { scope });
    const liveAll = watchInteraction(client, all.handles.listAll, { scope });
    const liveBilling = watchInteraction(client, all.handles.billing, { scope });
    const stops = [
      liveOrg1.subscribe(() => {}),
      liveOrg2.subscribe(() => {}),
      liveAll.subscribe(() => {}),
      liveBilling.subscribe(() => {}),
      mountRead(client, "specs.listByOrg", async () => { counts.unscoped += 1; }, scope),
    ];
    await expect.poll(() => [counts.org1, counts.org2, counts.all, counts.billing]).toEqual([1, 1, 1, 1]);

    // Scoped write to org-1 refreshes org-1, coarse listAll, and unscoped mountRead,
    // while leaving disjoint org-2 and billing untouched.
    await client.call(all.handles.sync, { specId: "spec-1", orgId: "org-1" });
    await expect.poll(() => counts.org1).toBe(2);
    expect(counts.org2).toBe(1);
    expect(counts.all).toBe(2);
    expect(counts.billing).toBe(1);
    expect(counts.unscoped).toBe(1);
    expect(seen.find((event) => event.interactionId === "specs.sync")).toMatchObject({
      scopedReads: ["specs:spec-1"],
      scopedChanges: ["specs:org:org-1", "specs:spec-1"],
    });

    // Coarse write ("specs") subsumes scoped reads and refreshes both org-1 and org-2.
    await client.call(all.handles.bulkRebuild);
    await expect.poll(() => [counts.org1, counts.org2, counts.all]).toEqual([3, 2, 3]);
    expect(counts.billing).toBe(1);

    // Local direct mutation via createInvocationState also narrows invalidation by input.
    const localSync = createInvocationState(client, all.handles.sync, "direct", { scope });
    const boundNoObserver = bindProjection(all, installed.installation, { admit: () => ({ decision: "allow" }) });
    if (boundNoObserver.status !== "bound") throw new Error("did not bind");
    const quietHandler = createProtocolHandler({ binding: boundNoObserver.binding, path: "/boundary", context: () => undefined });
    const quietClient = createProjectionClient(await compositionTransport((request) => quietHandler(request)));
    const quietScope = createInteractionCacheScope();
    let quietOrg1 = 0;
    let quietOrg2 = 0;
    const stopQuiet1 = mountRead(quietClient, "specs.listByOrg", async () => { quietOrg1 += 1; }, quietScope, { orgId: "org-1" });
    const stopQuiet2 = mountRead(quietClient, "specs.listByOrg", async () => { quietOrg2 += 1; }, quietScope, { orgId: "org-2" });
    const quietSync = createInvocationState(quietClient, all.handles.sync, "direct", { scope: quietScope });
    const edit = { specId: "spec-2", orgId: "org-1" };
    const pending = quietSync.invoke(edit);
    edit.orgId = "org-2";
    await pending;
    expect(written.at(-1)).toBe("org-1");
    await expect.poll(() => quietOrg1).toBe(1);
    expect(quietOrg2).toBe(0);

    edit.orgId = "org-1";
    const unsubscribe = quietSync.subscribe(() => { edit.orgId = "org-2"; });
    await quietSync.invoke(edit);
    unsubscribe();
    expect(written.at(-1)).toBe("org-1");
    await expect.poll(() => quietOrg1).toBe(2);
    edit.orgId = "org-1";
    const refreshing = invalidateReadsForChange(quietClient, all.handles.sync, quietScope, edit);
    edit.orgId = "org-2";
    await refreshing;
    expect([quietOrg1, quietOrg2]).toEqual([3, 0]);

    const raw = quietClient.callRaw("specs.sync", edit);
    edit.orgId = "org-1";
    await raw;
    expect(written.at(-1)).toBe("org-2");
    await expect(quietSync.invoke({ ...edit, orgId: undefined } as never))
      .rejects.toMatchObject({ code: "SCHEMA_MISMATCH" });
    expect(quietSync.getSnapshot().phase).toBe("failed");
    await expect(quietSync.invoke(edit)).resolves.toBe("synced");

    // Invalid input does not leak scoped footprints into observations.
    const invalidOutcome = await bound.binding.invoke({
      interaction: bound.binding.resolve("specs.sync")!,
      mode: "direct",
      input: { bad: true },
    });
    expect(invalidOutcome.certainty).toBe("not-started");
    const invalidEvent = seen.at(-1);
    expect(invalidEvent?.interactionId).toBe("specs.sync");
    expect(invalidEvent?.certainty).toBe("not-started");
    expect(invalidEvent?.scopedReads).toBeUndefined();
    expect(invalidEvent?.scopedChanges).toBeUndefined();

    localSync.dispose();
    quietSync.dispose();
    stopQuiet1();
    stopQuiet2();
    for (const stop of stops) stop();
    liveOrg1.dispose();
    liveOrg2.dispose();
    liveAll.dispose();
    liveBilling.dispose();
  });
  it("records exactly what an agent saw without changing the callable contract", async () => {
    const compiled = compileInteractions(interactions);
    const projection = projectAllDirect(compiled);
    const first = presentProjection(projection, { inspect: { title: "Read notebook", description: "Read the current research." } });
    const changed = presentProjection(projection, { inspect: { title: "Read notebook", description: "Read the current research before proposing changes." } });
    expect(first.projectionDigest).toBe(changed.projectionDigest);
    expect(first.presentationDigest).not.toBe(changed.presentationDigest);
    expect(first.interactions).toEqual([expect.objectContaining({
      alias: "inspect", interactionId: "notebook.inspect", modes: ["direct"],
      inputSchema: { type: "null" }, directOutputSchema: { type: "string" },
      title: "Read notebook", description: "Read the current research.",
    })]);
    expect(() => presentProjection(projection, { erase: { description: "Delete notebook" } } as never)).toThrow();
    expect(() => presentProjection(projection, { inspect: { inputSchema: { type: "number" } } } as never)).toThrow();
    expect((presentProjection(pickProjection(projection))).interactions).toEqual([]);
    const request = projectInteractions(compiled, { inspect: { interaction: compiled.handles.inspect, modes: ["request"] } });
    expect((presentProjection(request)).interactions[0]).not.toHaveProperty("directOutputSchema");
  });
  it("an agent outcome refreshes the human screen even when observation delivery fails afterward", async () => {
    let title = "before";
    const definitions = {
      read: defineInteraction({ id: "notebook.read", output, reads: ["notebook"] }),
      write: defineInteraction({ id: "notebook.write", input: output, output, changes: ["notebook"] }),
    };
    const compiled = compileInteractions(definitions);
    const all = projectAllDirect(compiled);
    const agent = pickProjection(all, "write");
    const screen = pickProjection(all, "read");
    const installed = installInteractions(compiled, {
      installationId: "shared:notebook:1", realizationIds: directRealizationIds(compiled, "release-1"),
      implementations: implementInteractions<typeof definitions, { run: string; secret: string }>(definitions, {
        read: () => title,
        write: (input) => { title = input; if (input === "uncertain") throw new Error("connection lost after write"); return title; },
      }),
    });
    const scope = createInteractionCacheScope();
    const seen: InvocationObservation[] = [];
    const agentBound = bindProjection(agent, installed.installation, {
      admit: () => ({ decision: "allow" }),
      observation: {
        correlate: (context) => ({ run: context.run }),
        publish: async (event) => {
          seen.push(event);
          await invalidateReadsForObservation(event, scope);
          throw new Error("activity publisher unavailable");
        },
      },
    });
    const screenBound = bindProjection(screen, installed.installation, { admit: () => ({ decision: "allow" }) });
    if (agentBound.status !== "bound" || screenBound.status !== "bound") throw new Error("did not bind");
    const context = { run: "run-7", secret: "credential" };
    const clientFor = async (binding: typeof agentBound.binding | typeof screenBound.binding) => {
      const handler = createProtocolHandler({ binding, path: "/boundary", context: () => context });
      return createProjectionClient(await compositionTransport((request) => handler(request)));
    };
    const human = await clientFor(screenBound.binding);
    const robot = await clientFor(agentBound.binding);
    let displayed = await human.call(screen.handles.read);
    let refreshes = 0;
    const unmount = mountRead(human, "notebook.read", async () => { refreshes += 1; displayed = await human.call(screen.handles.read); }, scope);
    await expect(robot.call(agent.handles.write, "after")).resolves.toBe("after");
    expect(displayed).toBe("after");
    expect(seen[0]).toMatchObject({ version: 1, certainty: "completed", resultKind: "returned", correlation: { run: "run-7" }, changes: ["notebook"] });
    expect(JSON.stringify(seen)).not.toContain("credential");
    await expect(robot.call(agent.handles.write, "uncertain")).rejects.toMatchObject({ certainty: "unknown" });
    expect(displayed).toBe("uncertain");
    expect(seen[1]).toMatchObject({ certainty: "unknown", resultKind: "fault" });
    expect(refreshes).toBe(2);
    await invalidateReadsForObservation({ ...seen[0], installationId: "another:installation" }, scope);
    await invalidateReadsForObservation({ ...seen[0], installationDigest: `sha256:${"0".repeat(64)}` }, scope);
    await invalidateReadsForObservation({ ...seen[0], mode: "request", certainty: "not-started", resultKind: "proposed" }, scope);
    await invalidateReadsForObservation({ ...seen[0], certainty: "not-started", resultKind: "denied" }, scope);
    expect(refreshes).toBe(2);
    unmount();
  });
  it("a host revision changes realization pins even when contracts and deployment name stay the same", async () => {
    const compiled = compileInteractions(interactions);
    const projection = projectAllDirect(compiled);
    let executions = 0;
    async function deploy(revision: string) {
      const { installation } = installInteractions(compiled, {
        installationId: "notebook:deployment",
        realizationIds: directRealizationIds(compiled, revision),
        implementations: implementInteractions(interactions, { inspect() { executions += 1; return revision; } }),
      });
      const result = bindProjection(projection, installation, { admit: () => ({ decision: "allow" }) });
      if (result.status !== "bound") throw new Error("did not bind");
      return createProtocolHandler({ binding: result.binding, path: "/boundary", context: () => undefined });
    }
    let handler = await deploy("release-1");
    const transport = await compositionTransport((request) => handler(request));
    const old = createProjectionClient(transport);
    await expect(old.call(projection.handles.inspect)).resolves.toBe("release-1");
    handler = await deploy("release-2");
    await expect(old.call(projection.handles.inspect)).rejects.toMatchObject({ code: "STALE_BINDING" });
    expect(executions).toBe(1);
    await expect(createProjectionClient(transport).call(projection.handles.inspect)).resolves.toBe("release-2");
    expect(() => directRealizationIds(compiled, "")).toThrow();
  });
  it("offline request references cannot invent a realized proposal type", async () => {
    const compiled = compileInteractions(interactions);
    const projection = projectInteractions(compiled, { inspect: { interaction: compiled.handles.inspect, modes: ["request"] } });
    const source = { compiled, module: "./notebook.boundary", export: "interactions" };
    const value = { projection, source, exportName: "refs", members: { inspect: { definition: "inspect" } } };
    const render = (candidate: typeof value) => renderHostArtifacts({ references: { request: { name: "request", value: candidate } } });
    const files = render(value).files;
    expect(new TextDecoder().decode(new Uint8Array(files[0]!.bytes))).toContain('import("@foxworth/boundary/program").JsonValue');
    expect(() => render({ ...value, members: { inspect: { definition: "inspect", requestOutput: { module: "./guessed", export: "Preview" } } } } as typeof value)).toThrow("requires a Binding");
    expect(() => render({ ...value, projection: {} } as typeof value)).toThrow();
  });
  it("ships references without an implementation and checks them when connecting later", async () => {
    const compiled = compileInteractions(interactions);
    const projection = projectAllDirect(compiled);
    const artifacts = renderHostArtifacts({ references: { notebook: { name: "notebook", value: {
      projection,
      source: { compiled, module: "./notebook.boundary", export: "interactions" },
      exportName: "references", members: { inspect: { definition: "inspect" } },
    } } } });
    const source = new TextDecoder().decode(new Uint8Array(artifacts.files[0]!.bytes));
    const js = stripTypeScriptTypes(source).replace("export const references", "const references");
    const generated: { references: typeof projection.handles } = { references: new Function(`${js}; return references;`)() };
    const { installation } = installInteractions(compiled, {
      installationId: "offline:1", realizationIds: { inspect: { direct: "inspect:1" } },
      implementations: implementInteractions(interactions, { inspect: () => "connected later" }),
    });
    const bound = bindProjection(projection, installation, { admit: () => ({ decision: "allow" }) });
    if (bound.status !== "bound") throw new Error("did not bind");
    const handler = createProtocolHandler({ binding: bound.binding, path: "/boundary", context: () => undefined });
    const client = createProjectionClient(await compositionTransport((request) => handler(request)));
    const refs = await pinProjectionReferences(client, generated.references);
    await expect(client.call(refs.inspect)).resolves.toBe("connected later");
    await expect(pinProjectionReferences(client, { inspect: { ...refs.inspect, contractDigest: `sha256:${"0".repeat(64)}` as const } })).rejects.toMatchObject({ code: "STALE_REFERENCE" });
  });
  it("an observer with an empty surface binds and handshakes without acquiring any interaction", async () => {
    const compiled = compileInteractions(interactions);
    const full = projectAllDirect(compiled);
    const empty = pickProjection(full);
    const declaredEmpty = projectInteractions(compiled, {});
    expect(empty.projectionDigest).toBe(declaredEmpty.projectionDigest);
    expect(empty.projectionDigest).toBe(laws.emptySurface.projectionDigest);
    expect(empty.program.programDigest).toBe(laws.emptySurface.programDigest);
    expect(empty.manifest.interactions).toHaveLength(laws.emptySurface.selectedInteractions);
    let calls = 0;
    const { installation } = installInteractions(compiled, {
      installationId: "notebook:observer:1",
      realizationIds: { inspect: { direct: "inspect:1" } },
      implementations: implementInteractions(interactions, { inspect() { calls += 1; return "notebook"; } }),
    });
    const bound = bindProjection(empty, installation, { admit: () => ({ decision: "allow" }) });
    expect(bound.status).toBe(laws.emptySurface.bindStatus);
    if (bound.status !== "bound") throw new Error("observer did not bind");
    const handler = createProtocolHandler({ binding: bound.binding, path: "/boundary", context: () => undefined });
    const client = createProjectionClient(await compositionTransport(handler));
    const manifest = await client.inspect();
    expect(manifest.interactions).toHaveLength(laws.emptySurface.bindingInteractions);
    await expect(client.callRaw("notebook.inspect", null))
      .rejects.toMatchObject({ code: laws.emptySurface.unselectedInvocation });
    // @ts-expect-error an empty caller has no callable handle
    await expect(bound.binding.connect().call(full.handles.inspect)).rejects.toMatchObject({ certainty: "not-started" });
    expect(calls).toBe(laws.emptySurface.callableInteractions);
    expect(bound.controller.revoke()).toBe(true);
  });
});

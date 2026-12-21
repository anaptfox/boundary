import { createProjectionClient } from "@foxworth/boundary/client";
import { describe, expect, it } from "vitest";
import { portableSchema } from "@foxworth/boundary/program";
import { executeHandoff, validateHandoffInvocation, type HandoffOutcome } from "@foxworth/boundary/handoff";
import {
  bindProjection,
  compileInteractions,
  defineInteraction,
  implementInteractions,
  installInteractions,
  projectInteractions,
} from "../../packages/core/host/index";
import { createRemoteSession, RemoteSessionError } from "@foxworth/boundary/http";

const Input = portableSchema<{ readonly value: string }>({
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
  additionalProperties: false,
});
const Output = portableSchema<{ readonly value: string }>({
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
  additionalProperties: false,
});

async function fixture(installationId = "installation:remote-session", output = Output) {
  const interactions = {
    echo: defineInteraction({ id: "remote.echo", input: Input, output, reads: [], changes: [] }),
  } as const;
  const compiled = compileInteractions(interactions);
  const implementations = implementInteractions<typeof interactions, undefined>(interactions, {
    echo(input) { return { value: input.value }; },
  });
  const { installation } = installInteractions<typeof interactions, undefined>(compiled, {
    installationId,
    implementations,
    realizationIds: { echo: { direct: "realization:remote.echo" } },
  });
  const projection = projectInteractions(compiled, {
    echo: { interaction: compiled.handles.echo, modes: ["direct"] },
  });
  const result = bindProjection(projection, installation, { admit: () => ({ decision: "allow" }) });
  if (result.status !== "bound") throw new Error("fixture did not bind");
  return result.binding;
}

function response(value: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...Object.fromEntries(new Headers(headers)) } });
}

describe("checked HTTP remote session", () => {
  it("coalesces discovery and conditionally revalidates with a matching 304", async () => {
    const binding = await fixture();
    let gets = 0;
    let clock = 100;
    const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
      gets++;
      if (gets === 1) {
        await Promise.resolve();
        return response(binding.manifest, 200, { etag: '"v1"' });
      }
      expect(new Headers(init?.headers).get("if-none-match")).toBe('"v1"');
      return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    };
    const session = createRemoteSession({ baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 20, clock: () => clock, fetch });
    const [one, two] = await Promise.all([session.inspect(), session.inspect()]);
    expect(one).toBe(two);
    expect(gets).toBe(1);
    clock += 21;
    expect(await session.inspect()).toBe(one);
    expect(gets).toBe(2);
    session.close();
  });

  it("shares a forced refresh, treats clock rollback as expired, and snapshots options", async () => {
    const binding = await fixture();
    let clock = 100;
    let gets = 0;
    let release!: (value: Response) => void;
    let announceRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { announceRefresh = resolve; });
    const headers = new Headers({ authorization: "first" });
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 20, clock: () => clock, headers,
      fetch: async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe("first");
        gets++;
        if (gets === 2) {
          announceRefresh();
          return await new Promise<Response>((resolve) => { release = resolve; });
        }
        return response(binding.manifest, 200, { etag: '"stable"' });
      },
    });
    headers.set("authorization", "mutated");
    await session.inspect();
    const refreshing = session.inspect({ refresh: true });
    await refreshStarted;
    const following = session.inspect();
    expect(gets).toBe(2);
    release(response(binding.manifest, 200, { etag: '"stable-2"' }));
    expect(await following).toBe(await refreshing);
    clock = 0;
    await session.inspect();
    expect(gets).toBe(3);
    session.close();
  });

  it("rejects an already aborted inspect without starting discovery", async () => {
    let gets = 0;
    const abort = new AbortController();
    abort.abort();
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: "installation:expected", maxAgeMs: 1000,
      fetch: async () => { gets++; return response({}); },
    });
    await expect(session.inspect({ signal: abort.signal })).rejects.toMatchObject({ failure: { code: "CALL_DETACHED", dispatched: false } });
    expect(gets).toBe(0);
    session.close();
  });

  it("fences a replacement installation and never posts after refresh detects it", async () => {
    const binding = await fixture();
    const replacement = await fixture("installation:replacement");
    let posts = 0;
    let gets = 0;
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 50,
      fetch: async (_url, init) => {
        if (init?.method === "POST") { posts++; return response({}); }
        gets++;
        return response(gets === 1 ? binding.manifest : replacement.manifest, 200, { etag: `"${gets}"` });
      },
    });
    await session.inspect();
    await expect(session.inspect({ refresh: true })).rejects.toMatchObject({ failure: { code: "STALE_CONNECTION", dispatched: false } });
    await expect(session.invoke({ interactionId: "remote.echo", mode: "direct" }, { value: "x" })).rejects.toMatchObject({ failure: { code: "STALE_CONNECTION" } });
    expect(posts).toBe(0);
    session.close();
  });

  it("checks selection, mode, expected digest and input before dispatch; dynamic selection succeeds", async () => {
    const binding = await fixture();
    let posts = 0;
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async (_url, init) => {
        if (init?.method === "POST") {
          posts++;
          const invocation = JSON.parse(String(init.body)) as Parameters<typeof executeHandoff>[1];
          return response(await executeHandoff(binding, invocation, undefined));
        }
        return response(binding.manifest, 200, { etag: '"binding"' });
      },
    });
    const digest = binding.manifest.interactions[0]!.expectedContractDigest;
    await expect(session.invoke({ interactionId: "remote.missing", mode: "direct" }, { value: "x" })).rejects.toMatchObject({ failure: { code: "INTERACTION_NOT_EXPOSED" } });
    await expect(session.invoke({ interactionId: "remote.echo", mode: "request" }, { value: "x" })).rejects.toMatchObject({ failure: { code: "INTERACTION_NOT_EXPOSED" } });
    await expect(session.invoke({ interactionId: "remote.echo", mode: "direct" }, { value: 9 } as never)).rejects.toMatchObject({ failure: { code: "INPUT_SCHEMA_MISMATCH" } });
    await expect(session.invoke({ interactionId: "remote.echo", mode: "direct", expectedContractDigest: `sha256:${"0".repeat(64)}` }, { value: "x" })).rejects.toMatchObject({ failure: { code: "CONTRACT_MISMATCH" } });
    expect(posts).toBe(0);
    const outcome = await session.invoke({ interactionId: "remote.echo", mode: "direct" }, { value: "dynamic" });
    expect(outcome.result).toEqual({ kind: "returned", value: { value: "dynamic" } });
    expect(posts).toBe(1);
    expect(digest).toBe(binding.manifest.interactions[0]!.expectedContractDigest);
    session.close();
  });

  it("snapshots selection and input before waiting for discovery", async () => {
    const binding = await fixture();
    let release!: (value: Response) => void;
    let sent: unknown;
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async (_url, init) => {
        if (init?.method === "POST") {
          sent = JSON.parse(String(init.body));
          return response(await executeHandoff(binding, sent as Parameters<typeof executeHandoff>[1], undefined));
        }
        return await new Promise<Response>((resolve) => { release = resolve; });
      },
    });
    const selection = { interactionId: "remote.echo", mode: "direct" as const };
    const input = { value: "before" };
    const pending = session.invoke(selection, input);
    selection.interactionId = "remote.other";
    input.value = "after";
    release(response(binding.manifest));
    await pending;
    expect(sent).toMatchObject({ interactionId: "remote.echo", input: { value: "before" } });
    session.close();
  });

  it("detaches one discovery waiter without canceling another, and close discards late discovery", async () => {
    const binding = await fixture();
    let release!: (value: Response) => void;
    let gets = 0;
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async () => { gets++; return await new Promise<Response>((resolve) => { release = resolve; }); },
    });
    const abort = new AbortController();
    const abandoned = session.inspect({ signal: abort.signal });
    const surviving = session.inspect();
    abort.abort();
    await expect(abandoned).rejects.toMatchObject({ failure: { code: "CALL_DETACHED", dispatched: false } });
    expect(gets).toBe(1);
    release(response(binding.manifest));
    expect((await surviving).installationId).toBe(binding.manifest.installationId);
    session.close();
    session.close();

    let resolveLate!: (value: Response) => void;
    const closing = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async () => await new Promise<Response>((resolve) => { resolveLate = resolve; }),
    });
    const late = closing.inspect();
    closing.close();
    await expect(late).rejects.toMatchObject({ failure: { code: "CLIENT_CLOSED" } });
    resolveLate(response(binding.manifest));

    let resolveBody!: (value: unknown) => void;
    let announceBody!: () => void;
    const bodyStarted = new Promise<void>((resolve) => { announceBody = resolve; });
    const parsing = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => await new Promise<unknown>((resolve) => { resolveBody = resolve; announceBody(); }),
      }) as Response,
    });
    const waitingBody = parsing.inspect();
    await bodyStarted;
    parsing.close();
    await expect(waitingBody).rejects.toMatchObject({ failure: { code: "CLIENT_CLOSED" } });
    resolveBody(binding.manifest);
  });

  it("reports a dropped POST reply as unknown after one attempt with input-free correlation", async () => {
    const binding = await fixture();
    let posts = 0;
    const secret = "do not echo this input";
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async (_url, init) => {
        if (init?.method === "POST") { posts++; throw new Error(secret); }
        return response(binding.manifest);
      },
    });
    let error: unknown;
    try { await session.invoke({ interactionId: "remote.echo", mode: "direct" }, { value: secret }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(RemoteSessionError);
    expect(error).toMatchObject({ failure: { code: "OUTCOME_UNAVAILABLE", dispatched: true, certainty: "unknown", phase: "transport", invocation: { interactionId: "remote.echo" } } });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(posts).toBe(1);
    session.close();
  });

  it("allows a distinct call after a lost reply without replaying the first invocation", async () => {
    const binding = await fixture();
    const inputs: unknown[] = [];
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async (_url, init) => {
        if (init?.method !== "POST") return response(binding.manifest);
        const invocation = validateHandoffInvocation(JSON.parse(String(init.body)));
        inputs.push(invocation.input);
        const outcome = await executeHandoff(binding, invocation, undefined);
        if (inputs.length === 1) throw new Error("reply lost after execution");
        return response(outcome);
      },
    });
    try {
      const selection = { interactionId: "remote.echo", mode: "direct" } as const;
      await expect(session.invoke(selection, { value: "first" })).rejects.toMatchObject({
        failure: { dispatched: true, certainty: "unknown", phase: "transport" },
      });
      expect(inputs).toEqual([{ value: "first" }]);
      const next = await session.invoke(selection, { value: "second" });
      expect(next.result).toEqual({ kind: "returned", value: { value: "second" } });
      expect(inputs).toEqual([{ value: "first" }, { value: "second" }]);
    } finally {
      session.close();
    }
  });

  it("keeps abort and close after POST in the unknown outcome state", async () => {
    const binding = await fixture();
    let posts = 0;
    const callAbort = new AbortController();
    let announcePost!: () => void;
    const postStarted = new Promise<void>((resolve) => { announcePost = resolve; });
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async (_url, init) => {
        if (init?.method === "POST") {
          posts++;
          announcePost();
          return await new Promise<Response>(() => undefined); // Deliberately ignores AbortSignal.
        }
        return response(binding.manifest);
      },
    });
    const aborted = session.invoke({ interactionId: "remote.echo", mode: "direct" }, { value: "x" }, { signal: callAbort.signal });
    await postStarted;
    callAbort.abort();
    await expect(aborted).rejects.toMatchObject({ failure: { code: "OUTCOME_UNAVAILABLE", dispatched: true, certainty: "unknown" } });
    expect(posts).toBe(1);
    session.close();

    let announceClosingPost!: () => void;
    const closingPostStarted = new Promise<void>((resolve) => { announceClosingPost = resolve; });
    const closing = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async (_url, init) => init?.method === "POST"
        ? (announceClosingPost(), await new Promise<Response>(() => undefined))
        : response(binding.manifest),
    });
    const pending = closing.invoke({ interactionId: "remote.echo", mode: "direct" }, { value: "x" });
    await closingPostStarted;
    closing.close();
    await expect(pending).rejects.toMatchObject({ failure: { code: "OUTCOME_UNAVAILABLE", dispatched: true, certainty: "unknown" } });
  });

  it("turns invalid or mismatched replies into unknown without inventing an outcome", async () => {
    const binding = await fixture();
    let posts = 0;
    const outcome = await executeHandoff(binding, {
      version: 1,
      bindingDigest: binding.manifest.bindingDigest,
      installationId: binding.manifest.installationId,
      interactionId: "remote.echo",
      expectedContractDigest: binding.manifest.interactions[0]!.expectedContractDigest,
      actualContractDigest: binding.manifest.interactions[0]!.actualContractDigest,
      mode: "direct",
      realizationId: binding.manifest.interactions[0]!.realizationId,
      input: { value: "x" },
    }, undefined);
    const badPins = { ...outcome, installationId: "installation:other" } as HandoffOutcome;
    const badOutput = {
      ...outcome,
      result: { kind: "returned", value: { value: 9 } },
    } as unknown as HandoffOutcome;
    const session = createRemoteSession({
      baseUrl: "http://local", expectedInstallationId: binding.manifest.installationId, maxAgeMs: 1000,
      fetch: async (_url, init) => {
        if (init?.method === "POST") { posts++; return response(posts === 1 ? badPins : badOutput); }
        return response(binding.manifest);
      },
    });
    await expect(session.invoke({ interactionId: "remote.echo", mode: "direct" }, { value: "x" })).rejects.toMatchObject({ failure: { code: "OUTCOME_UNAVAILABLE", dispatched: true, certainty: "unknown", phase: "response" } });
    await expect(session.invoke({ interactionId: "remote.echo", mode: "direct" }, { value: "x" })).rejects.toMatchObject({ failure: { code: "OUTCOME_UNAVAILABLE", dispatched: true, certainty: "unknown", phase: "response" } });
    expect(posts).toBe(2);
    session.close();
  });
});

it("bounds large discovery separately from invocation and snapshots the policy", async () => {
  const output = portableSchema<{ readonly value: string }>({
    type: "object",
    properties: {
      value: { type: "string" },
      ...Object.fromEntries(Array.from({ length: 350 }, (_, i) => [
        "field" + i, { type: "string", enum: Array.from({ length: 16 }, (_, n) => String(n)) },
      ])),
    },
    required: ["value"],
    additionalProperties: false,
  });
  const { manifest } = await fixture("installation:large", output);
  const transport = {
    inspect: async () => structuredClone(manifest),
    invoke: async () => { throw new Error("oversized invocation reached transport"); },
  };
  await expect(createProjectionClient(transport).inspect()).rejects.toMatchObject({
    code: "INVALID_RESPONSE", cause: { code: "PAYLOAD_TOO_MANY_NODES" },
  });
  const manifestLimits = { maxTotalNodes: 40000, maxPayloadBytes: 589824 };
  const client = createProjectionClient(transport, { manifestLimits });
  const session = createRemoteSession({
    baseUrl: "http://local", expectedInstallationId: manifest.installationId,
    maxAgeMs: 0, fetch: async () => response(manifest), manifestLimits,
  });
  manifestLimits.maxTotalNodes = 1;
  try {
    expect((await client.inspect()).bindingDigest).toBe(manifest.bindingDigest);
    expect((await session.inspect()).bindingDigest).toBe(manifest.bindingDigest);
    await expect(client.callRaw("remote.echo", Array.from({ length: 20 }, () => Array(600).fill(0))))
      .rejects.toMatchObject({ code: "PAYLOAD_TOO_MANY_NODES" });
  } finally {
    session.close();
  }
});

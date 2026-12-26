import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  bindProjection,
  compileInteractions,
  createBindingSlot,
  declaredInteractionError,
  defineInteraction,
  direct,
  implementInteractions,
  installInteractions,
  projectInteractions,
  type BindingSlot,
  type ProjectionBindingManifest,
} from "@foxworth/boundary";
import { createControlRequestContributions } from "../../packages/core/host/control";
import {
  createHandoffDispatcher,
  createHandoffInvocation,
  httpStatusForRejectionCode,
  isConflictRejectionCode,
  rejectionToError,
  RemoteInvocationError,
  RemoteProtocolRejection,
  statusForRemoteResult,
  type HandoffBindingSlot,
  type HandoffDispatcher,
  type HandoffInvocation,
  type HandoffOutcome,
  type HandoffRejection,
  type HandoffValidationIssue,
} from "@foxworth/boundary/handoff";
import {
  createProjectionClient,
  createRemoteSession,
  RemoteSessionError,
  type ClientInvokeFraming,
  type ClientTransport,
} from "@foxworth/boundary/client";
import {
  createProtocolHandler,
  fetchTransport,
} from "@foxworth/boundary/http";
import {
  createBoundaryWaistTransport,
  exposeBoundaryOnWaist,
  type WaistClaimLike,
  type WaistCourier,
  type WaistPacket,
  type WaistReceipt,
} from "@foxworth/boundary/waist";
import { portableSchema } from "@foxworth/boundary/program";

type HandoffRejectionVector = Readonly<{
  version: 1;
  conflictRule: Readonly<{
    status: 409;
    codePrefixes: readonly string[];
    codes: readonly string[];
    otherwise: 400;
  }>;
  requestOutcomeConflictMappings: readonly Readonly<{
    controlErrorCode: string;
    outcomeResultKind: "fault";
    outcomeCause: "idempotency-conflict" | "idempotency-fenced" | "precondition-failed";
    certainty: "not-started";
    httpStatus: 409;
    dispatched: true;
  }>[];
  diagnosticCodes: readonly Readonly<{
    code: string;
    kind: "protocol";
    path: string;
    forwardCompat?: boolean;
    isConflict: boolean;
    httpStatus: 400 | 409;
    certainty: "not-started";
    dispatched: false;
  }>[];
  issuesPreservationCases: readonly Readonly<{
    name: string;
    envelope: Readonly<{
      error: Readonly<{
        kind: "protocol";
        code: string;
        path: string;
        issues?: readonly HandoffValidationIssue[];
        message: string;
      }>;
    }>;
    expected: Readonly<{
      code: string;
      path: string;
      isConflict: boolean;
      certainty: "not-started";
      issues?: readonly HandoffValidationIssue[];
      hasIssues?: boolean;
    }>;
  }>[];
  clientCertaintyCases: readonly Readonly<{
    name: string;
    transport: "http" | "transport-neutral";
    httpStatus: number | null;
    wireRejection: Readonly<{
      kind: "protocol" | "internal";
      code: string;
      path?: string;
      message: string;
    }>;
    expectedPathOmitted?: boolean;
    expectedClientVariant: "RemoteProtocolRejection" | "TransportFault";
    expectedIsConflict?: boolean;
    expectedCertainty: "not-started" | "unknown";
    mustNotDegradeToUnknown?: boolean;
  }>[];
}>;

const rejectionVector = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL("../conformance/v1/handoff-rejection.json", import.meta.url),
    ),
    "utf8",
  ),
) as HandoffRejectionVector;

const NoteInput = portableSchema<Readonly<{ id: string; text?: string }>>({
  type: "object",
  properties: {
    id: { type: "string" },
    text: { type: "string" },
  },
  required: ["id"],
  additionalProperties: false,
});
const NoteOutput = portableSchema<Readonly<{ id: string; text: string }>>({
  type: "object",
  properties: {
    id: { type: "string" },
    text: { type: "string" },
  },
  required: ["id", "text"],
  additionalProperties: false,
});
const NoteError = portableSchema<Readonly<{ id: string }>>({
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
  additionalProperties: false,
});
const PingOut = portableSchema<Readonly<{ pong: boolean; key: string }>>({
  type: "object",
  properties: {
    pong: { type: "boolean" },
    key: { type: "string" },
  },
  required: ["pong", "key"],
  additionalProperties: false,
});
const Empty = portableSchema<Record<string, never>>({
  type: "object",
  properties: {},
  additionalProperties: false,
});

type HostCtx = Readonly<{
  actor: string;
  controlErrorCode?: string;
  failPartially?: boolean;
}>;

function createNotesApp(
  options: {
    installationId?: string;
    realizationSuffix?: string;
    admit?: (ctx: HostCtx) => boolean;
  } = {},
) {
  const interactions = {
    read: defineInteraction({
      id: "notes.read",
      input: NoteInput,
      output: NoteOutput,
      errors: { NOT_FOUND: NoteError },
      reads: ["notes"],
      changes: [],
    }),
    publish: defineInteraction({
      id: "notes.publish",
      input: NoteInput,
      output: NoteOutput,
      reads: ["notes"],
      changes: ["notes"],
    }),
    ping: defineInteraction({
      id: "notes.ping",
      output: Empty,
      reads: [],
      changes: [],
    }),
  } as const;

  const compiled = compileInteractions(interactions);
  const directReadCalls: string[] = [];
  const directPublishCalls: string[] = [];
  const requestPublishCalls: Array<Readonly<{ id: string; requestMeta?: unknown }>> = [];

  const implementations = implementInteractions<typeof interactions, HostCtx>(interactions, {
    read(input, ctx) {
      directReadCalls.push(`${ctx.actor}:${input.id}`);
      if (input.id === "missing") {
        throw declaredInteractionError(interactions.read, "NOT_FOUND", { id: input.id });
      }
      if (ctx.failPartially) {
        throw new Error("partial write failure");
      }
      return { id: input.id, text: input.text ?? "stored" };
    },
    publish(input) {
      directPublishCalls.push(input.id);
      return { id: input.id, text: input.text ?? "published" };
    },
    ping: () => ({}),
  });

  const requests = createControlRequestContributions<typeof interactions, HostCtx>(compiled, {
    publish: {
      interaction: compiled.handles.publish,
      controlDigest: compiled.handles.publish.contractDigest,
      previewSchema: NoteOutput,
      request(input, ctx, _policy, requestMeta) {
        if (ctx.controlErrorCode) {
          const err = new Error("control rejection") as Error & { code: string };
          err.code = ctx.controlErrorCode;
          throw err;
        }
        requestPublishCalls.push({ id: input.id, requestMeta });
        return {
          id: input.id,
          text: `${input.text ?? "queued"}:${requestMeta?.idempotencyKey ?? "none"}`,
        };
      },
    },
    ping: {
      interaction: compiled.handles.ping,
      controlDigest: compiled.handles.ping.contractDigest,
      previewSchema: PingOut,
      request(_input, _ctx, _policy, requestMeta) {
        return { pong: true, key: requestMeta?.idempotencyKey ?? "none" };
      },
    },
  });

  const installationId = options.installationId ?? "installation:notes:v1";
  const rSuffix = options.realizationSuffix ?? "v1";
  const { installation } = installInteractions<typeof interactions, HostCtx>(compiled, {
    installationId,
    implementations,
    requests,
    realizationIds: {
      read: { direct: `realization:notes.read.direct:${rSuffix}` },
      publish: {
        direct: `realization:notes.publish.direct:${rSuffix}`,
        request: `realization:notes.publish.request:${rSuffix}`,
      },
      ping: {
        direct: `realization:notes.ping.direct:${rSuffix}`,
        request: `realization:notes.ping.request:${rSuffix}`,
      },
    },
  });

  const projection = projectInteractions(compiled, {
    read: direct(compiled.handles.read),
    publish: { interaction: compiled.handles.publish, modes: ["request"] },
    ping: { interaction: compiled.handles.ping, modes: ["direct", "request"] },
  });

  const admit = (req: Readonly<{ context: HostCtx }>) =>
    options.admit && !options.admit(req.context)
      ? { decision: "deny" as const, reason: "ACTOR_DENIED" }
      : { decision: "allow" as const };

  const bound = bindProjection(projection, installation, { admit });
  if (bound.status !== "bound") throw new Error("notes fixture must bind");

  const slot = createBindingSlot(projection, bound);
  return {
    compiled,
    projection,
    installation,
    bound,
    slot,
    admit,
    directReadCalls,
    directPublishCalls,
    requestPublishCalls,
  };
}

// ============================================================================
// Synthetic Binary Frame & Blind Mailbox Transports over `createHandoffDispatcher`
// ============================================================================

function createBinaryFrameTransport(
  dispatcher: HandoffDispatcher<HostCtx>,
  resolveContext: (frameHeader: string) => HostCtx,
  header = "peer:binary",
): ClientTransport {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function frame(message: unknown): Uint8Array {
    const jsonBytes = encoder.encode(JSON.stringify(message));
    const buf = new Uint8Array(4 + jsonBytes.byteLength);
    new DataView(buf.buffer).setUint32(0, jsonBytes.byteLength, false);
    buf.set(jsonBytes, 4);
    return buf;
  }

  function unframe(bytes: Uint8Array): unknown {
    const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
    return JSON.parse(decoder.decode(bytes.subarray(4, 4 + len)));
  }

  async function handleWire(reqBytes: Uint8Array): Promise<Uint8Array> {
    const msg = unframe(reqBytes) as { op: string; invocation?: unknown };
    if (msg.op === "inspect") {
      return frame({ ok: true, manifest: await dispatcher.inspect() });
    }
    const result = await dispatcher.dispatch(msg.invocation, () => resolveContext(header));
    if (result.kind === "outcome") {
      return frame({ ok: true, outcome: result.outcome });
    }
    return frame({ ok: false, rejection: result.rejection });
  }

  return {
    async inspect(): Promise<ProjectionBindingManifest> {
      const res = unframe(await handleWire(frame({ op: "inspect" }))) as {
        manifest: ProjectionBindingManifest;
      };
      return res.manifest;
    },
    async invoke(invocation: HandoffInvocation, framing?: ClientInvokeFraming): Promise<HandoffOutcome> {
      if (framing?.signal?.aborted) {
        throw new RemoteInvocationError("transport", "aborted before send");
      }
      const res = unframe(await handleWire(frame({ op: "invoke", invocation }))) as
        | { ok: true; outcome: HandoffOutcome }
        | { ok: false; rejection: HandoffRejection };
      if (res.ok) return res.outcome;
      if (res.rejection.kind === "protocol") {
        throw rejectionToError(res.rejection);
      }
      throw new RemoteInvocationError("response", "binary frame internal failure");
    },
  };
}

function createMailboxTransport(
  dispatcher: HandoffDispatcher<HostCtx>,
  resolveContext: () => HostCtx,
): ClientTransport {
  const queue: Array<{
    envelope: { kind: "inspect" } | { kind: "invoke"; invocation: HandoffInvocation };
    reply: (msg: unknown) => void;
  }> = [];

  async function flush() {
    while (queue.length > 0) {
      const item = queue.shift()!;
      if (item.envelope.kind === "inspect") {
        item.reply({ kind: "manifest", manifest: await dispatcher.inspect() });
      } else {
        const res = await dispatcher.dispatch(item.envelope.invocation, resolveContext);
        item.reply(res);
      }
    }
  }

  function post(envelope: { kind: "inspect" } | { kind: "invoke"; invocation: HandoffInvocation }): Promise<any> {
    return new Promise((resolve) => {
      queue.push({ envelope, reply: resolve });
      queueMicrotask(() => { void flush(); });
    });
  }

  return {
    async inspect() {
      const res = await post({ kind: "inspect" });
      return res.manifest as ProjectionBindingManifest;
    },
    async invoke(invocation: HandoffInvocation) {
      const res = await post({ kind: "invoke", invocation });
      if (res.kind === "outcome") return res.outcome as HandoffOutcome;
      if (res.rejection.kind === "protocol") {
        throw rejectionToError(res.rejection);
      }
      throw new RemoteInvocationError("response", "mailbox internal rejection");
    },
  };
}

describe("handoff-rejection.json conformance vectors", () => {
  it("matches conflictRule and all diagnosticCodes across protocol rejection helpers", () => {
    for (const entry of rejectionVector.diagnosticCodes) {
      const expectedConflict =
        rejectionVector.conflictRule.codePrefixes.some((p) => entry.code.startsWith(p)) ||
        rejectionVector.conflictRule.codes.includes(entry.code);
      expect(expectedConflict, entry.code).toBe(entry.isConflict);
      expect(isConflictRejectionCode(entry.code), entry.code).toBe(entry.isConflict);
      expect(
        httpStatusForRejectionCode(entry.code),
        entry.code,
      ).toBe(entry.isConflict ? rejectionVector.conflictRule.status : rejectionVector.conflictRule.otherwise);

      const err = new RemoteProtocolRejection({
        code: entry.code,
        path: entry.path,
      });
      expect(err.code, entry.code).toBe(entry.code);
      expect(err.path, entry.code).toBe(entry.path);
      expect(err.isConflict, entry.code).toBe(entry.isConflict);
      expect(err.certainty, entry.code).toBe(entry.certainty);
      expect(err.httpStatus, entry.code).toBeUndefined();
      expect("remoteCode" in err, entry.code).toBe(false);
      expect("status" in err, entry.code).toBe(false);
    }
  });

  it("preserves validation issues in exact order and omits absent issues across HTTP wire framing", async () => {
    const app = createNotesApp();
    const protocol = createProtocolHandler({
      binding: app.bound.binding,
      context: () => ({ actor: "tester" }),
      path: "/_boundary",
    });

    for (const c of rejectionVector.issuesPreservationCases) {
      const transport = fetchTransport({
        baseUrl: "https://example.test/_boundary",
        fetch: async (input, init) => {
          if (String(input).endsWith("/invoke")) {
            const status = httpStatusForRejectionCode(c.envelope.error.code);
            return Response.json(c.envelope, { status });
          }
          return protocol(new Request(input, init));
        },
      });
      const client = createProjectionClient(transport);
      let caught: unknown;
      try {
        await client.call(app.projection.handles.ping);
      } catch (err) {
        caught = err;
      }
      expect(caught, c.name).toBeInstanceOf(RemoteProtocolRejection);
      const rejection = caught as RemoteProtocolRejection;
      expect(rejection.code, c.name).toBe(c.expected.code);
      expect(rejection.path, c.name).toBe(c.expected.path);
      expect(rejection.isConflict, c.name).toBe(c.expected.isConflict);
      expect(rejection.certainty, c.name).toBe(c.expected.certainty);
      if (c.expected.hasIssues === false) {
        expect(rejection.issues, c.name).toBeUndefined();
        expect(Object.hasOwn(rejection, "issues"), c.name).toBe(false);
      } else {
        expect(rejection.issues, c.name).toEqual(c.expected.issues);
        expect(Object.isFrozen(rejection.issues), c.name).toBe(true);
      }
    }
  });

  it("satisfies every clientCertaintyCase across HTTP and transport-neutral couriers", async () => {
    const app = createNotesApp();
    const protocol = createProtocolHandler({
      binding: app.bound.binding,
      context: () => ({ actor: "certainty" }),
      path: "/_boundary",
    });

    for (const c of rejectionVector.clientCertaintyCases) {
      if (c.transport === "http") {
        const client = createProjectionClient(
          fetchTransport({
            baseUrl: "https://example.test/_boundary",
            fetch: async (input, init) => {
              if (String(input).endsWith("/invoke")) {
                return Response.json(
                  { error: c.wireRejection },
                  { status: c.httpStatus! },
                );
              }
              return protocol(new Request(input, init));
            },
          }),
        );
        let caught: unknown;
        try {
          await client.call(app.projection.handles.ping);
        } catch (err) {
          caught = err;
        }
        if (c.expectedClientVariant === "RemoteProtocolRejection") {
          expect(caught, c.name).toBeInstanceOf(RemoteProtocolRejection);
          expect((caught as RemoteProtocolRejection).certainty, c.name).toBe(c.expectedCertainty);
          expect((caught as RemoteProtocolRejection).code, c.name).toBe(c.wireRejection.code);
        } else {
          expect(caught, c.name).toBeInstanceOf(RemoteInvocationError);
          expect((caught as RemoteInvocationError).certainty, c.name).toBe(c.expectedCertainty);
          if (c.expectedPathOmitted) {
            expect("path" in c.wireRejection, c.name).toBe(false);
          }
        }
      } else {
        const neutralTransport: ClientTransport = {
          inspect: async () => app.bound.binding.manifest,
          invoke: async () => {
            throw rejectionToError({
              kind: "protocol",
              certainty: "not-started",
              code: c.wireRejection.code,
              path: c.wireRejection.path!,
              isConflict: isConflictRejectionCode(c.wireRejection.code),
              message: c.wireRejection.message,
            });
          },
        };
        const session = createRemoteSession({
          transport: neutralTransport,
          expectedInstallationId: app.installation.installationId,
          maxAgeMs: 1000,
        });
        let caught: unknown;
        try {
          await session.invoke({ interactionId: "notes.ping", mode: "direct" }, null);
        } catch (err) {
          caught = err;
        }
        expect(caught, c.name).toBeInstanceOf(RemoteProtocolRejection);
        const err = caught as RemoteProtocolRejection;
        expect(err.certainty, c.name).toBe(c.expectedCertainty);
        expect(err.httpStatus, c.name).toBeUndefined();
        if (c.expectedIsConflict !== undefined) {
          expect(err.isConflict, c.name).toBe(c.expectedIsConflict);
        }
        session.close();
      }
    }
  });

  it("maps requestOutcomeConflictMappings to fault outcomes with not-started certainty and HTTP 409", async () => {
    for (const mapping of rejectionVector.requestOutcomeConflictMappings) {
      const app = createNotesApp();
      const handler = createProtocolHandler({
        binding: app.bound.binding,
        context: () => ({ actor: "alice", controlErrorCode: mapping.controlErrorCode }),
        path: "/_boundary",
      });
      const inv = await createHandoffInvocation(
        app.bound.binding.manifest,
        "notes.publish",
        "request",
        { id: "n1", text: "hi" },
        undefined,
        { requestMeta: { idempotencyKey: "k-conflict" } },
      );
      const res = await handler(
        new Request("https://example.test/_boundary/invoke", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(inv),
        }),
      );
      expect(res.status, mapping.controlErrorCode).toBe(mapping.httpStatus);
      const outcome = (await res.json()) as HandoffOutcome;
      expect(outcome.certainty, mapping.controlErrorCode).toBe(mapping.certainty);
      expect(outcome.result, mapping.controlErrorCode).toEqual({
        kind: mapping.outcomeResultKind,
        cause: mapping.outcomeCause,
      });
      expect(statusForRemoteResult(outcome), mapping.controlErrorCode).toBe(mapping.httpStatus);
    }
  });
});

describe("createHandoffDispatcher, lifted createRemoteSession, and multi-transport parity", () => {
  it("satisfies structural HandoffBindingSlot assignability and shares cache across rebind", async () => {
    expectTypeOf<BindingSlot<any, HostCtx>>().toExtend<HandoffBindingSlot>();
    const app = createNotesApp();
    const rebinds: string[] = [];
    const dispatcher = createHandoffDispatcher<HostCtx>(app.slot, {
      onBindingChanged: (m) => rebinds.push(m.bindingDigest),
    });

    const http = createProtocolHandler({
      binding: app.slot,
      context: () => ({ actor: "http" }),
      path: "/_boundary",
    });
    const binary = createBinaryFrameTransport(dispatcher, (actor) => ({ actor }));
    const mailbox = createMailboxTransport(dispatcher, () => ({ actor: "mailbox" }));

    const httpClient = createProjectionClient(
      fetchTransport({
        baseUrl: "https://example.test/_boundary",
        fetch: (i, init) => http(new Request(i, init)),
      }),
    );
    const binClient = createProjectionClient(binary);
    const boxClient = createProjectionClient(mailbox);

    await expect(httpClient.call(app.projection.handles.read, { id: "1" })).resolves.toEqual({
      id: "1",
      text: "stored",
    });
    await expect(binClient.call(app.projection.handles.read, { id: "2" })).resolves.toEqual({
      id: "2",
      text: "stored",
    });
    await expect(boxClient.call(app.projection.handles.read, { id: "3" })).resolves.toEqual({
      id: "3",
      text: "stored",
    });
    expect(dispatcher.activeHandoffBuilds).toBe(1);

    // Context resolver must not run on malformed envelopes
    let contextCalled = 0;
    const malformed = await dispatcher.dispatch(
      { version: 2 },
      () => {
        contextCalled += 1;
        return { actor: "never" };
      },
    );
    expect(contextCalled).toBe(0);
    expect(malformed).toMatchObject({
      kind: "rejection",
      rejection: {
        kind: "protocol",
        code: "UNSUPPORTED_VERSION",
        certainty: "not-started",
        isConflict: false,
      },
    });

    // Context error stays sanitized with certainty: "not-started" and no path
    const secret = "db-password-leak";
    const ctxFail = await dispatcher.dispatch(
      await createHandoffInvocation(app.slot.manifest, "notes.ping", "direct", null),
      () => {
        throw new Error(secret);
      },
    );
    expect(ctxFail).toMatchObject({
      kind: "rejection",
      rejection: {
        kind: "internal",
        code: "REMOTE_EXECUTION_FAILED",
        certainty: "not-started",
      },
    });
    expect("path" in (ctxFail as { rejection: Record<string, unknown> }).rejection).toBe(false);
    expect(JSON.stringify(ctxFail)).not.toContain(secret);

    // Live BindingSlot.rebind() updates both dispatcher and HTTP handler
    const nextApp = createNotesApp({
      installationId: app.installation.installationId,
      realizationSuffix: "v2",
    });
    const rebound = app.slot.rebind(nextApp.installation, { admit: () => ({ decision: "allow" }) });
    expect(rebound.status).toBe("rebound");

    // A fresh handshake observes the rebound Binding and rebuilds CheckedHandoff once
    await expect(createProjectionClient(binary).inspect()).resolves.toMatchObject({
      bindingDigest: app.slot.manifest.bindingDigest,
    });
    expect(dispatcher.activeHandoffBuilds).toBe(2);
    expect(rebinds).toEqual([app.slot.manifest.bindingDigest]);

    // Old pinned client is rejected pre-dispatch with STALE_BINDING
    await expect(binClient.call(app.projection.handles.ping)).rejects.toMatchObject({
      name: "RemoteProtocolRejection",
      code: "STALE_BINDING",
      isConflict: true,
      certainty: "not-started",
    });
    await expect(httpClient.call(app.projection.handles.ping)).rejects.toMatchObject({
      name: "RemoteProtocolRejection",
      code: "STALE_BINDING",
      isConflict: true,
      certainty: "not-started",
      httpStatus: 409,
    });
  });

  it("threads requestMeta through createProjectionClient and lifted createRemoteSession across transports", async () => {
    const app = createNotesApp();
    const dispatcher = createHandoffDispatcher<HostCtx>(app.bound.binding);
    const http = createProtocolHandler({
      binding: app.bound.binding,
      context: () => ({ actor: "client" }),
      path: "/_boundary",
    });

    const httpClient = createProjectionClient(
      fetchTransport({
        baseUrl: "https://example.test/_boundary",
        fetch: (i, init) => http(new Request(i, init)),
      }),
    );

    const p1 = await httpClient.request(
      app.projection.handles.publish,
      { id: "n1", text: "draft" },
      { requestMeta: { idempotencyKey: "client-key-1", preconditions: { rev: 1 } } },
    );
    expect(p1).toEqual({ id: "n1", text: "draft:client-key-1" });

    const p2 = await httpClient.request(app.projection.handles.ping, {
      requestMeta: { idempotencyKey: "ping-zero-arity" },
    });
    expect(p2).toEqual({ pong: true, key: "ping-zero-arity" });

    const p3 = await httpClient.requestRaw(
      "notes.publish",
      { id: "n2", text: "raw" },
      { requestMeta: { idempotencyKey: "raw-key-2" } },
    );
    expect(p3).toEqual({ id: "n2", text: "raw:raw-key-2" });

    // Lifted createRemoteSession over Binary Frame and Mailbox
    let closeCalls = 0;
    const binTransport: ClientTransport = {
      ...createBinaryFrameTransport(dispatcher, () => ({ actor: "session" })),
      close: () => {
        closeCalls += 1;
      },
    };
    const session = createRemoteSession({
      transport: binTransport,
      expectedInstallationId: app.installation.installationId,
      maxAgeMs: 1000,
    });
    const out = await session.invoke(
      { interactionId: "notes.publish", mode: "request" },
      { id: "n3", text: "from-session" },
      { requestMeta: { idempotencyKey: "session-key-3" } },
    );
    expect(out.certainty).toBe("not-started");
    expect(out.result).toEqual({
      kind: "proposed",
      proposal: { id: "n3", text: "from-session:session-key-3" },
    });

    // Default closeTransport: false keeps shared transport open
    session.close();
    expect(closeCalls).toBe(0);

    // Mailbox session with closeTransport: true closes courier
    const boxSession = createRemoteSession({
      transport: {
        ...createMailboxTransport(dispatcher, () => ({ actor: "mailbox" })),
        close: () => {
          closeCalls += 1;
        },
      },
      expectedInstallationId: app.installation.installationId,
      maxAgeMs: 1000,
      closeTransport: true,
    });
    const outBox = await boxSession.invoke(
      {
        interactionId: "notes.publish",
        mode: "request",
        requestMeta: { idempotencyKey: "mailbox-key-4" },
      },
      { id: "n4", text: "box" },
    );
    expect(outBox.result).toEqual({
      kind: "proposed",
      proposal: { id: "n4", text: "box:mailbox-key-4" },
    });
    boxSession.close();
    expect(closeCalls).toBe(1);
    await expect(boxSession.inspect()).rejects.toBeInstanceOf(RemoteSessionError);
  });

  it("reports post-dispatch unexpected throw as internal unknown without path", async () => {
    const app = createNotesApp();
    let manifestReads = 0;
    const crashingTarget = {
      get manifest() {
        manifestReads += 1;
        if (manifestReads >= 2) {
          throw new Error("unexpected post-dispatch crash");
        }
        return app.bound.binding.manifest;
      },
      resolve: (id: string) => app.bound.binding.resolve(id),
      invoke: (...args: unknown[]) => app.bound.binding.invoke(...(args as [any, any])),
    };
    const dispatcher = createHandoffDispatcher(crashingTarget);
    const inv = await createHandoffInvocation(
      app.bound.binding.manifest,
      "notes.ping",
      "direct",
      null,
    );
    const res = await dispatcher.dispatch(inv, () => ({ actor: "boom" }));
    expect(res).toMatchObject({
      kind: "rejection",
      rejection: {
        kind: "internal",
        code: "REMOTE_EXECUTION_FAILED",
        certainty: "unknown",
      },
    });
    expect("path" in (res as { rejection: Record<string, unknown> }).rejection).toBe(false);
  });
});

describe("@foxworth/boundary/waist structural courier adapter", () => {
  it("reports why a host refused the manifest, through every client layer", async () => {
    const app = createNotesApp();
    const endpoint = exposeBoundaryOnWaist<HostCtx>(app.slot, {
      context: (packet) => ({ actor: packet.from }),
      verifyPacket: () => ({ ok: false, code: "CLAIM_REVOKED" }),
    });
    const refusing = () => createBoundaryWaistTransport(
      { name: "in-memory-waist", send: (packet) => endpoint.receive(packet) },
      "peer:host",
      null,
    );
    const refusal = { name: "RemoteProtocolRejection", code: "CLAIM_REVOKED", path: "waist.packet.verify", certainty: "not-started" };

    await expect(refusing().inspect()).rejects.toMatchObject(refusal);
    const client = createProjectionClient(refusing());
    await expect(client.inspect()).rejects.toMatchObject(refusal);
    await expect(client.callRaw("notes.read", { id: "a" })).rejects.toMatchObject(refusal);
    const session = createRemoteSession({
      transport: refusing(),
      expectedInstallationId: app.installation.installationId,
      maxAgeMs: 0,
    });
    await expect(session.inspect()).rejects.toMatchObject(refusal);
    await expect(session.invoke({ interactionId: "notes.read", mode: "direct" }, { id: "a" })).rejects.toMatchObject(refusal);
  });

  it("does not pass on a manifest refusal it cannot validate", async () => {
    const refuseWith = (rejection: unknown) => createBoundaryWaistTransport(
      {
        name: "untrusted",
        send: async (packet) => ({
          v: 1, packetId: packet.id, certainty: "not-started", status: "rejected", rejection,
        }) as WaistReceipt,
      },
      "peer:host",
      null,
    );
    for (const rejection of [
      undefined,
      { kind: "internal", code: "REMOTE_EXECUTION_FAILED", certainty: "not-started", message: "x" },
      { kind: "protocol", code: "", path: "p" },
      { kind: "protocol", code: "C", path: "p", issues: "not a list" },
    ]) {
      await expect(refuseWith(rejection).inspect()).rejects.toMatchObject({
        name: "AdapterError", code: "INVALID_RESPONSE", path: "waist.inspect",
      });
    }
  });

  it("enforces direct vs request, outer/inner bindingDigest pins, positive active-root hooks, 4 certainties, and rebind", async () => {
    const app = createNotesApp();
    const activeRoots = new Set<string>(["peer:host"]);
    let chainValid = true;
    const receipts: WaistReceipt[] = [];

    const endpoint = exposeBoundaryOnWaist<HostCtx>(app.slot, {
      context: (packet) => ({
        actor: packet.from,
        failPartially: (packet.payload as { invocation?: { input?: { id?: string } } })
          .invocation?.input?.id === "partial",
      }),
      verifyChain: () => chainValid,
      hasActiveRoot: (packet) =>
        packet.cap !== null && activeRoots.has(packet.cap.issuer),
      requireClaim: true,
    });

    const courier: WaistCourier = {
      name: "in-memory-waist",
      send: (packet) => endpoint.receive(packet),
    };

    const claim: WaistClaimLike = {
      capId: "cap:notes:1",
      issuer: "peer:host",
      subject: "peer:caller",
      bindingDigest: app.slot.manifest.bindingDigest,
      expiresAt: Date.now() + 60_000,
      scope: ["notes.*"],
    };

    const transport = createBoundaryWaistTransport(courier, "peer:host", claim, {
      onReceipt: (r) => receipts.push(r),
    });
    const session = createRemoteSession({
      transport,
      expectedInstallationId: app.installation.installationId,
      maxAgeMs: 0,
    });

    // 1. Inspect + conditional not-modified revalidation over Waist
    const m1 = await session.inspect();
    expect(m1.bindingDigest).toBe(app.slot.manifest.bindingDigest);
    const m2 = await session.inspect({ refresh: true });
    expect(m2.bindingDigest).toBe(app.slot.manifest.bindingDigest);
    expect(receipts.some((r) => r.status === "not-modified" && r.certainty === "not-started")).toBe(true);

    // 2. All HandoffResult kinds & certainties preserved untouched
    const returned = await session.invoke(
      { interactionId: "notes.read", mode: "direct" },
      { id: "n1", text: "ok" },
    );
    expect(returned.certainty).toBe("completed");
    expect(returned.result).toEqual({ kind: "returned", value: { id: "n1", text: "ok" } });

    const declaredErr = await session.invoke(
      { interactionId: "notes.read", mode: "direct" },
      { id: "missing" },
    );
    expect(declaredErr.certainty).toBe("completed");
    expect(declaredErr.result).toEqual({
      kind: "declared-error",
      code: "NOT_FOUND",
      details: { id: "missing" },
    });

    const proposed = await session.invoke(
      { interactionId: "notes.publish", mode: "request" },
      { id: "n2", text: "review" },
      { requestMeta: { idempotencyKey: "waist-req-1" } },
    );
    expect(proposed.certainty).toBe("not-started");
    expect(proposed.result).toEqual({
      kind: "proposed",
      proposal: { id: "n2", text: "review:waist-req-1" },
    });

    // Deny admission -> denied + not-started
    const deniedApp = createNotesApp({ admit: () => false });
    const deniedEndpoint = exposeBoundaryOnWaist<HostCtx>(deniedApp.bound.binding, {
      context: (p) => ({ actor: p.from }),
    });
    const deniedReceipts: WaistReceipt[] = [];
    const deniedClient = createProjectionClient(
      createBoundaryWaistTransport(
        { name: "denied", send: (p) => deniedEndpoint.receive(p) },
        "peer:host",
        null,
        { onReceipt: (r) => deniedReceipts.push(r) },
      ),
    );
    await expect(
      deniedClient.call(deniedApp.projection.handles.read, { id: "n1" }),
    ).rejects.toMatchObject({ certainty: "not-started", code: "CALL_NOT_ADMITTED" });
    expect(deniedReceipts.at(-1)).toMatchObject({
      status: "denied",
      certainty: "not-started",
      outcome: { result: { kind: "denied", code: "CALL_NOT_ADMITTED" } },
    });

    // Fault with `not-completed` certainty preserved in WaistReceipt
    const partialOutcome = await session.invoke(
      { interactionId: "notes.read", mode: "direct" },
      { id: "partial" },
    );
    expect(partialOutcome.result).toEqual({ kind: "fault", cause: "realization-failed" });
    expect(receipts.at(-1)?.certainty).toBe(partialOutcome.certainty);
    expect(["not-completed", "unknown"]).toContain(receipts.at(-1)?.certainty);

    // Explicitly verify a synthetic `not-completed` receipt passes through untouched
    const notCompletedTransport = createBoundaryWaistTransport(
      {
        name: "synthetic-not-completed",
        send: async (pkt): Promise<WaistReceipt> => {
          if (pkt.payload.op === "boundary.manifest/v1") {
            return endpoint.receive(pkt);
          }
          const inv = pkt.payload.invocation as HandoffInvocation;
          return {
            v: 1,
            packetId: pkt.id,
            certainty: "not-completed",
            status: "fault",
            bindingDigest: inv.bindingDigest,
            outcome: {
              version: 1,
              bindingDigest: inv.bindingDigest,
              installationId: inv.installationId,
              interactionId: inv.interactionId,
              expectedContractDigest: inv.expectedContractDigest,
              actualContractDigest: inv.actualContractDigest,
              mode: inv.mode,
              realizationId: inv.realizationId,
              certainty: "not-completed",
              result: { kind: "fault", cause: "realization-failed" },
            },
          };
        },
      },
      "peer:host",
      claim,
    );
    const notCompletedOutcome = await notCompletedTransport.invoke(
      await createHandoffInvocation(app.slot.manifest, "notes.read", "direct", { id: "x" }),
    );
    expect(notCompletedOutcome.certainty).toBe("not-completed");

    // 3. Forged direct on request-only notes.publish rejected pre-dispatch (`MODE_NOT_EXPOSED`)
    const forgedDirectInv = await createHandoffInvocation(
      app.slot.manifest,
      "notes.publish",
      "request",
      { id: "forged" },
    );
    const forgedPacket: WaistPacket = {
      v: 1,
      id: "forged-direct",
      from: "peer:caller",
      to: "peer:host",
      cap: claim,
      kind: "invoke",
      bindingDigest: app.slot.manifest.bindingDigest,
      payload: {
        op: "boundary.invoke/v1",
        invocation: {
          ...forgedDirectInv,
          mode: "direct",
        },
      },
    };
    const forgedReceipt = await endpoint.receive(forgedPacket);
    expect(forgedReceipt.status).toBe("rejected");
    expect(forgedReceipt.certainty).toBe("not-started");
    expect(forgedReceipt.rejection).toMatchObject({
      kind: "protocol",
      code: "MODE_NOT_EXPOSED",
      certainty: "not-started",
    });
    expect(app.directPublishCalls).toHaveLength(0);

    // 4. Positive active-root & chain hooks fail closed (`not-started`)
    chainValid = false;
    const validInv = await createHandoffInvocation(
      app.slot.manifest,
      "notes.read",
      "direct",
      { id: "blocked-by-chain" },
    );
    const badChainReceipt = await endpoint.receive({
      v: 1,
      id: "bad-chain",
      from: "peer:caller",
      to: "peer:host",
      cap: claim,
      kind: "invoke",
      bindingDigest: app.slot.manifest.bindingDigest,
      payload: { op: "boundary.invoke/v1", invocation: validInv },
    });
    expect(badChainReceipt.status).toBe("rejected");
    expect(badChainReceipt.certainty).toBe("not-started");
    chainValid = true;

    activeRoots.delete("peer:host");
    const inactiveRootReceipt = await endpoint.receive({
      v: 1,
      id: "inactive-root",
      from: "peer:caller",
      to: "peer:host",
      cap: claim,
      kind: "invoke",
      bindingDigest: app.slot.manifest.bindingDigest,
      payload: { op: "boundary.invoke/v1", invocation: validInv },
    });
    expect(inactiveRootReceipt.status).toBe("rejected");
    expect(inactiveRootReceipt.certainty).toBe("not-started");
    activeRoots.add("peer:host");

    // 5. Outer envelope bindingDigest mismatch fails closed pre-dispatch
    const staleOuterReceipt = await endpoint.receive({
      v: 1,
      id: "stale-outer",
      from: "peer:caller",
      to: "peer:host",
      cap: claim,
      kind: "invoke",
      bindingDigest: `sha256:${"0".repeat(64)}`,
      payload: { op: "boundary.invoke/v1", invocation: validInv },
    });
    expect(staleOuterReceipt).toMatchObject({
      status: "rejected",
      certainty: "not-started",
      rejection: {
        kind: "protocol",
        code: "STALE_BINDING",
        path: "waist.packet.bindingDigest",
      },
    });

    // 6. Live BindingSlot rebind pins both outer envelope and inner claim to new bindingDigest
    const nextApp = createNotesApp({
      installationId: app.installation.installationId,
      realizationSuffix: "v2",
    });
    app.slot.rebind(nextApp.installation, { admit: () => ({ decision: "allow" }) });
    // Even with maxAgeMs: 0 (re-inspecting new manifest), the old capability claim is fenced by bindingDigest!
    await expect(
      session.invoke({ interactionId: "notes.read", mode: "direct" }, { id: "after-rebind" }),
    ).rejects.toMatchObject({
      name: "RemoteProtocolRejection",
      code: "STALE_BINDING",
      path: "waist.cap.bindingDigest",
      certainty: "not-started",
    });

    // A pinned session with maxAgeMs > 0 and no claim still gets STALE_BINDING from outer/invocation pin
    const pinnedUnclaimedSession = createRemoteSession({
      transport: createBoundaryWaistTransport(
        { name: "unclaimed", send: (p) => endpoint.receive(p) },
        "peer:host",
        null,
      ),
      expectedInstallationId: app.installation.installationId,
      maxAgeMs: 60_000,
    });
    // Wait: exposeBoundaryOnWaist has requireClaim: true above, so test on an endpoint without requireClaim
    pinnedUnclaimedSession.close();
    const openEndpoint = exposeBoundaryOnWaist<HostCtx>(app.slot, {
      context: (p) => ({ actor: p.from }),
    });
    const preRebindSlotApp = createNotesApp({ realizationSuffix: "v3" });
    const preDigest = app.slot.manifest.bindingDigest;
    const pinnedSession = createRemoteSession({
      transport: createBoundaryWaistTransport(
        { name: "open-waist", send: (p) => openEndpoint.receive(p) },
        "peer:host",
        null,
      ),
      expectedInstallationId: app.installation.installationId,
      maxAgeMs: 60_000,
    });
    await expect(pinnedSession.inspect()).resolves.toMatchObject({ bindingDigest: preDigest });
    app.slot.rebind(preRebindSlotApp.installation, { admit: () => ({ decision: "allow" }) });
    await expect(
      pinnedSession.invoke({ interactionId: "notes.read", mode: "direct" }, { id: "stale-outer-pin" }),
    ).rejects.toMatchObject({
      name: "RemoteProtocolRejection",
      code: "STALE_BINDING",
      path: "waist.packet.bindingDigest",
      certainty: "not-started",
    });
    pinnedSession.close();

    session.close();
  });
});

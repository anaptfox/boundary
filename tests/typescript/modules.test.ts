import { describe, expect, it } from "vitest";
import { hashJson, portableSchema } from "@foxworth/boundary/program";
import { defineInteraction, defineModule, createModuleHost } from "@foxworth/boundary";

const ReadInput = portableSchema<{ readonly key: string }>({
  type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false,
});
const ReadOutput = portableSchema<{ readonly key: string; readonly value: string }>({
  type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"], additionalProperties: false,
});
const SaveInput = portableSchema<{ readonly key: string; readonly value: string }>({
  type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"], additionalProperties: false,
});
const SaveOutput = SaveInput;

const records = defineModule({
  read: defineInteraction({ id: "records.read", input: ReadInput, output: ReadOutput, reads: ["records"] }),
  save: defineInteraction({ id: "records.save", input: SaveInput, output: SaveOutput, changes: ["records"] }),
});
const capacity = defineModule({
  read: defineInteraction({ id: "capacity.read", input: ReadInput, output: ReadOutput, reads: ["capacity"] }),
});

describe("module authoring and host assembly", () => {
  it("keeps declarations reusable and exposes mixed modes through namespaced connected callers", async () => {
    const host = createModuleHost({
      installationId: "modules:test:v1",
      realizationVersion: "v1",
      modules: {
        records: records.install({
          handlers: {
            read: input => ({ ...input, value: "current" }),
          },
          requests: {
            save: {
              controlDigest: hashJson("module-test", {}),
              previewSchema: SaveOutput,
              request: input => input,
            },
          },
        }),
        capacity: capacity.install({ handlers: { read: input => ({ ...input, value: "large" }) } }),
      },
      callers: {
        assistant: {
          select: {
            records: records.select({ direct: ["read"], request: ["save"] }),
            capacity: capacity.select({ direct: ["read"] }),
          },
          admit: () => true,
        },
      },
    });
    const api = host.connect("assistant", { principal: "assistant" });
    await expect(api.records.direct.read({ key: "a" })).resolves.toMatchObject({ kind: "ok", value: { key: "a", value: "current" } });
    await expect(api.records.request.save({ key: "a", value: "new" })).resolves.toMatchObject({ kind: "proposed", certainty: "not-started", proposal: { key: "a", value: "new" } });
    await expect(api.capacity.direct.read({ key: "b" })).resolves.toMatchObject({ kind: "ok", value: { key: "b", value: "large" } });
    expect(Object.keys(host.compiled.handles)).toEqual(["records__read", "records__save", "capacity__read"]);
    expect(host.compiled.handles.records__read.interactionId).toBe("records.read");
    expect(host.compiled.handles.capacity__read.interactionId).toBe("capacity.read");
    host.revoke();
    await expect(api.records.direct.read({ key: "a" })).resolves.toMatchObject({ kind: "fault", cause: "revoked" });
  });

  it("keeps admission and lifecycle isolated across installations of the same module", async () => {
    let calls = 0;
    const clock = defineModule({ now: defineInteraction({ id: "clock.now", output: portableSchema<number>({ type: "number" }) }) });
    const installed = clock.install<{ allowed: boolean }>({ handlers: { now: () => ++calls } });
    const reader = {
      select: { clock: clock.select({ direct: ["now"] }) },
      admit: ({ context }: { context: { allowed: boolean } }) => context.allowed,
    };
    const make = (installationId: string) => createModuleHost({
      installationId, realizationVersion: "v1", modules: { clock: installed }, callers: { reader },
    });
    const first = make("clock:first");
    const second = make("clock:second");
    reader.admit = () => true;
    await expect(first.connect("reader", { allowed: false }).clock.direct.now()).resolves.toMatchObject({ kind: "denied" });
    expect(calls).toBe(0);
    first.revoke();
    await expect(second.connect("reader", { allowed: true }).clock.direct.now()).resolves.toMatchObject({ kind: "ok", value: 1 });
    second.revoke();
  });

  it("fails unavailable modes and invalid method arity before dispatch", async () => {
    const host = createModuleHost({
      installationId: "modules:validation:v1", realizationVersion: "v1",
      modules: { records: records.install({ handlers: { read: input => ({ ...input, value: "ok" }) } }) },
      callers: { reader: { select: { records: records.select({ direct: ["read"] }) }, admit: () => true } },
    });
    expect(() => createModuleHost({
      installationId: "unavailable", realizationVersion: "v1",
      modules: { records: records.install({ handlers: { read: input => ({ ...input, value: "ok" }) } }) },
      callers: { reader: { select: { records: records.select({ request: ["read"] }) }, admit: () => true } },
    })).toThrow("unavailable modes");
    const api = host.connect("reader", { principal: "reader" });
    expect(() => (api.records.direct.read as any)()).toThrow("expected 1 argument");
    expect(() => records.select({ direct: ["missing"] as never })).toThrow("unknown alias");
  });
});

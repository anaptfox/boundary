import { describe, expect, it } from "vitest";
import {
  admitAll, admitWhen, b, bindProjection, compileInteractions, defineInteraction, directRealizationIds,
  implementInteractions, installInteractions, pickProjection, projectAllDirect,
} from "@foxworth/boundary";
import { defineFixture, observe } from "@foxworth/boundary/devtools";

const item = b.object({ title: b.string() });
const definitions = {
  save: defineInteraction({ id: "items.save", input: item, output: item, changes: ["items"] }),
  get: defineInteraction({ id: "items.get", output: item, reads: ["items"] }),
};

function fixture(close = () => {}) {
  return defineFixture(async ({ tap, caller, defer }) => {
    defer(close);
    const compiled = compileInteractions(definitions);
    const implementations = implementInteractions<typeof definitions, boolean>(definitions, {
      save(input) { return input; },
      get() { return { title: "local" }; },
    });
    const { installation } = installInteractions<typeof definitions, boolean>(compiled, {
      installationId: "items:local", implementations, realizationIds: directRealizationIds(compiled, "v1"),
    });
    const all = projectAllDirect(compiled);
    const writer = bindProjection(all, installation, { tap, admit: admitWhen((allowed: boolean) => allowed, "read only") });
    const reader = bindProjection(pickProjection(all, "get"), installation, { tap, admit: admitAll });
    if (writer.status !== "bound" || reader.status !== "bound") throw new Error("Unbound fixture");
    return {
      subject: { writer: writer.binding.connect(), reader: reader.binding.connect() },
      callers: { writer: caller(writer.binding, true), reader: caller(reader.binding, true) },
    };
  });
}

describe("behavior observation", () => {
  it("skips a denied write but stops at an intervening completed write", async () => {
    const trace = await observe(fixture(), async ({ writer, reader }) => {
      await writer.direct.save({ title: "first" }, true);
      await writer.direct.save({ title: "second" }, true);
      await writer.try.save({ title: "denied" }, false);
      await reader.direct.get(true);
    });
    expect(trace.calls[2]).toMatchObject({ outcome: "denied", certainty: "not-started" });
    expect(trace.readbacks.map(pair => pair.observed)).toEqual([false, true]);
  });

  it("reports the exercise failure together with the cleanup failure", async () => {
    const exercise = new Error("exercise failed");
    const cleanup = new Error("cleanup failed");
    await expect(observe(fixture(() => { throw cleanup; }), async () => { throw exercise; }))
      .rejects.toMatchObject({ errors: [exercise, { errors: [cleanup] }] });
  });
});

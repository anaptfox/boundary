import { expect, it } from "vitest";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { defineFixture, observe, testApp } from "@foxworth/boundary/devtools";
import { current as documents } from "../../examples/apps/typescript/document-workspace/dev/fixture";
import { edit } from "../../examples/apps/typescript/document-workspace/dev/behaviors";

function workspace(close: () => void = () => {}) {
  return defineFixture(async ({ caller, defer }) => {
    defer(close);
    const host = createHost({
      who: defineInteraction({ id: "users.who", output: b.string(), reads: ["users"], changes: [] }),
    }, {
      installationId: "users:1", realizationVersion: "v1",
      handlers: { who: (actor: { name: string }) => actor.name },
      callers: { user: { direct: ["who"], admit: () => true } },
    });
    return {
      subject: host,
      callers: {
        alice: caller(host.bindings.user, { name: "Alice" }),
        bob: caller(host.bindings.user, { name: "Bob" }),
      },
    };
  });
}

it("uses separate actors on one Binding without weakening telemetry attribution", async () => {
  const fixture = workspace();
  const app = testApp(fixture, async () => {});
  expect(await app.run(async ({ alice, bob }) => [await alice.who(), await bob.who()])).toEqual(["Alice", "Bob"]);
  await expect(observe(fixture, async () => {})).rejects.toThrow("distinct bindings");
});

it("invalidates escaped actor methods before disposal and on later runs", async () => {
  let escaped: () => Promise<string>;
  const app = testApp(workspace(() => {
    expect(() => escaped()).toThrow("outside run()");
  }), async () => {});
  const actor = await app.run(async ({ alice }) => {
    escaped = alice.who;
    return alice;
  });
  await app.run(async ({ alice }) => {
    expect(() => actor.who()).toThrow("outside run()");
    expect(await alice.who()).toBe("Alice");
  });
});

it("preserves both exercise and disposal errors and closes actors on failure", async () => {
  const failure = new Error("workflow failed");
  const cleanup = new Error("cleanup failed");
  const app = testApp(workspace(() => { throw cleanup; }), async () => {});
  let escaped: () => Promise<string>;
  await expect(app.run(async ({ bob }) => {
    escaped = bob.who;
    throw failure;
  })).rejects.toMatchObject({ errors: [failure, expect.objectContaining({ errors: [cleanup] })] });
  expect(() => escaped()).toThrow("outside run()");
});

it("describes the Folio publication proposal separately from a direct save", async () => {
  const app = testApp(documents, edit);
  const [publish] = await app.describe("documents.publish");
  expect(publish).toMatchObject({
    mode: "request",
    request: { previewSchema: { required: expect.arrayContaining(["id", "proposalDigest", "preview"]) } },
  });
  expect(publish).not.toHaveProperty("output");
  expect(publish).not.toHaveProperty("errors");
  const [save] = await app.describe("documents.save");
  expect(save).toMatchObject({ mode: "direct", output: { required: expect.arrayContaining(["revision"]) } });
  expect(save).not.toHaveProperty("request");
  expect((await app.describe()).every(row => !("request" in row || "input" in row || "output" in row))).toBe(true);
});

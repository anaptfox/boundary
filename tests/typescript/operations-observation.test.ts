import { expect, it } from "vitest";
import {
  b, bindProjection, compileInteractions, defineInteraction, directRealizationIds,
  implementInteractions, installInteractions, pickProjection, projectAllDirect, restrictBinding,
} from "@foxworth/boundary";

const tasks = {
  list: defineInteraction({ id: "tasks.list", output: b.boolean(), reads: ["tasks"] }),
  finish: defineInteraction({
    id: "tasks.finish", input: b.object({ id: b.string() }), output: b.boolean(),
    reads: ["tasks"], changes: ["tasks"],
  }),
};
const compiled = compileInteractions(tasks);
const owner = projectAllDirect(compiled);
const finishOnly = pickProjection(owner, "finish");

// Test the host seam directly. A caller would receive only a zero-input closure.
// The application must still compare the version atomically at commit.
function fixture(options: { duringAdmission?: () => Promise<void>; failAfterWrite?: boolean } = {}) {
  const observed = Object.freeze({ id: "launch", version: 41 });
  const host = { authorized: true, open: true, version: observed.version as number };
  const writes: string[] = [];
  const checks: string[] = [];
  const installed = installInteractions<typeof tasks, typeof host>(compiled, {
    installationId: "tasks:scope",
    realizationIds: directRealizationIds(compiled, "tasks"),
    implementations: implementInteractions<typeof tasks, typeof host>(tasks, {
      list: () => host.open,
      finish(input) {
        writes.push(input.id);
        if (options.failAfterWrite) throw Error("lost acknowledgement");
        return true;
      },
    }),
  });
  const parent = bindProjection(owner, installed.installation, {
    admit({ context }) {
      checks.push("owner");
      return context.authorized ? { decision: "allow" } : { decision: "deny", reason: "role withdrawn" };
    },
  });
  if (parent.status !== "bound") throw Error("owner binding failed");
  const child = restrictBinding(parent.binding, {
    projection: finishOnly,
    async admit({ input, context }) {
      checks.push("scope");
      await options.duringAdmission?.();
      if ((input as { id: string }).id !== observed.id || !context.open || context.version !== observed.version) {
        return { decision: "deny", reason: "private launch observation expired" };
      }
      return { decision: "allow" };
    },
  });
  if (child.status !== "bound") throw Error("scoped binding failed");
  const { binding } = child;
  function invoke(input: unknown = { id: observed.id }, interaction = binding.resolve("tasks.finish")!) {
    return binding.invoke({ interaction, mode: "direct", input }, host);
  }
  return { host, parent, child, installed, checks, writes, invoke };
}

const denied = { certainty: "not-started", result: { kind: "denied", code: "CALL_NOT_ADMITTED" } };
const revoked = { certainty: "not-started", result: { kind: "fault", cause: "revoked" } };

it("only the scoped finish resolution can dispatch, with no caller-supplied evidence", async () => {
  const f = fixture();
  expect(f.child.binding.resolve("tasks.list")).toBeUndefined();
  for (const id of ["tasks.list", "tasks.finish"]) {
    await expect(f.invoke({ id: "launch" }, f.parent.binding.resolve(id)!))
      .rejects.toMatchObject({ cause: "invalid-invocation", certainty: "not-started" });
  }
  for (const input of [{ id: 1 }, { id: "launch", version: 41 }, { id: "launch", authorized: true }]) {
    expect(await f.invoke(input)).toMatchObject({
      certainty: "not-started", result: { kind: "fault", cause: "invalid-input" },
    });
  }
  expect(f.checks).toEqual([]);
  expect(await f.invoke({ id: "press" })).toMatchObject(denied);
  expect(f.writes).toEqual([]);
  expect(await f.invoke()).toMatchObject({ certainty: "completed", result: { kind: "returned", value: true } });
  expect(f.writes).toEqual(["launch"]);
});

it("a changed version cannot turn a live role denial into evidence for a retry", async () => {
  const f = fixture();
  f.host.version++;
  f.host.authorized = false;
  const role = await f.invoke();
  expect(role).toMatchObject(denied);
  expect(f.checks).toEqual(["owner"]);
  f.host.authorized = true;
  const expired = await f.invoke();
  expect(expired).toMatchObject(denied);
  expect(expired.result).toEqual(role.result);
  expect(JSON.stringify(expired)).not.toContain("private launch observation");
  f.host.version--;
  f.host.open = false;
  expect(await f.invoke()).toMatchObject(denied);
  expect(f.writes).toEqual([]);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it.each(["child", "parent", "installed"] as const)("rechecks %s revocation after suspended admission", async target => {
  const entered = deferred();
  const resume = deferred();
  const f = fixture({ duringAdmission: () => { entered.resolve(); return resume.promise; } });
  const pending = f.invoke();
  await entered.promise;
  f[target].controller.revoke();
  resume.resolve();
  expect(await pending).toMatchObject(revoked);
  expect(await f.invoke()).toMatchObject(revoked);
  expect(f.checks).toEqual(["owner", "scope"]);
  expect(f.writes).toEqual([]);
});

it("an exception after a write leaves certainty unknown and never replays the write", async () => {
  const f = fixture({ failAfterWrite: true });
  expect(await f.invoke()).toMatchObject({
    certainty: "unknown", result: { kind: "fault", cause: "realization-failed" },
  });
  expect(f.writes).toEqual(["launch"]);
});

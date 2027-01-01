import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  admitAll, bindProjection, compileInteractions, defineInteraction, direct,
  directRealizationIds, implementInteractions, installInteractions, projectInteractions, restrictBinding,
} from "@foxworth/boundary";
import { portableSchema, type JsonSchema } from "@foxworth/boundary/program";
import { generate } from "../../examples/concepts/blood/caller/generate";
import { createDeployExample } from "../../examples/snippets/typescript/deploy-app";
import { nativeTodo } from "./cross-language/native";

function withOutput(schema: JsonSchema, expected = schema) {
  const read = (output: JsonSchema) => defineInteraction({
    id: "todos.read", output: portableSchema<string>(output), reads: ["todos"],
  });
  const definitions = { read: read(schema) };
  const compiled = compileInteractions(definitions);
  const { installation } = installInteractions(compiled, {
    installationId: "blood:generator",
    implementations: implementInteractions(definitions, { read: () => "unused" }),
    realizationIds: directRealizationIds(compiled, "v1"),
  });
  const caller = compileInteractions({ read: read(expected) });
  const projection = projectInteractions(caller, { read: direct(caller.handles.read) });
  const bound = bindProjection(projection, installation, { admit: admitAll });
  if (bound.status !== "bound") throw new Error("test fixture did not bind");
  return bound.binding.manifest;
}

describe("experimental Blood caller", () => {
  it("matches the checked-in Todo service and rejects a modified handshake", async () => {
    const { binding } = await nativeTodo();
    const checkedIn = new URL("../../examples/concepts/blood/caller/generated.blood", import.meta.url);
    expect(generate(binding.manifest)).toBe(readFileSync(checkedIn, "utf8"));
    expect(() => generate({ ...binding.manifest, installationId: "different" }))
      .toThrow(expect.objectContaining({ code: "INVALID_MANIFEST" }));
  });

  it("exposes just the agent's three actions without inventing a declared error", () => {
    const source = generate(createDeployExample().host.bindings.agent.manifest);
    expect(source).toContain("fn read()");
    expect(source).toContain("fn logs()");
    expect(source).toContain("fn preview()");
    expect(source).not.toContain("promote");
    expect(source).not.toContain("declared-error");
  });

  it("emits only selected methods and preserves the contract id across aliasing", async () => {
    const { binding, compiled } = await nativeTodo();
    const projection = projectInteractions(compiled, { addItem: direct(compiled.handles.create) });
    const child = restrictBinding(binding, { projection, admit: admitAll });
    if (child.status !== "bound") throw new Error("test fixture did not restrict");
    const source = generate(child.binding.manifest);
    expect(source).toContain("fn add_item(input: AddItemInput)");
    expect(source).toContain('"todos.create"');
    expect(source).not.toContain("todos.list");
    expect(source).not.toContain("fn create(");
  });

  it("refuses empty services and names that are invalid or collide after conversion", async () => {
    const { binding, compiled } = await nativeTodo();
    const { create, list } = compiled.handles;
    for (const [selections, error] of [
      [{}, /empty/],
      [{ fn: direct(create) }, /reserved/],
      [{ ["x".repeat(124)]: direct(create) }, /128 bytes/],
      [{ $add: direct(create) }, /identifier/],
      [{ addItem: direct(create), add_item: direct(list) }, /collision/],
    ] as const) {
      const projection = projectInteractions(compiled, selections);
      const child = restrictBinding(binding, { projection, admit: admitAll });
      if (child.status !== "bound") throw new Error("test fixture did not restrict");
      expect(() => generate(child.binding.manifest)).toThrow(error);
    }
  });

  it("rejects a compatible but different contract before generating a caller", () => {
    const narrower = withOutput({ type: "string", enum: ["active"] }, { type: "string" });
    expect(() => generate(narrower)).toThrow(/exact contract for todos.read/);
  });

  it("rejects unsupported constraints and ambiguous enum variants", () => {
    const pattern = withOutput({ type: "string", pattern: "^abc" });
    expect(() => generate(pattern)).toThrow(/unsupported.*ReadOutput/i);
    const ambiguous = withOutput({ type: "string", enum: ["todo_item", "todoItem"] });
    expect(() => generate(ambiguous)).toThrow(/collision.*TodoItem/);
  });
});

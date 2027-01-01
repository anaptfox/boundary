import type { BindingInvocation, ProjectionBinding, RawInvocationOutcome } from "@foxworth/boundary";
import { createDiscoveryCatalog } from "@foxworth/boundary/harness";
import { normalizeJson, validateSchemaValue, type InvocationCertainty, type JsonValue } from "@foxworth/boundary/program";

export type ToolReply = { certainty: InvocationCertainty } & (
  | { kind: "ok"; value: JsonValue }
  | { kind: "declared-error"; code: string; hint?: string }
  | { kind: "requested"; reference: { id: string; digest: string } }
  | { kind: "unavailable" | "invalid" | "denied" | "fault"; hint?: string }
);

/** The host selects the Binding and actor for this turn. Only expose the returned methods. */
export function toolsFor<Context>(
  binding: Pick<ProjectionBinding, "manifest" | "resolve"> & {
    invoke(request: BindingInvocation, context: Context): Promise<RawInvocationOutcome>;
  },
  context: NoInfer<Context>,
) {
  const catalog = createDiscoveryCatalog(binding);
  const entries = new Map(catalog.listAll().map(({ name }) => {
    const item = catalog.describe(name)!;
    // A short tool name must resolve to exactly one mode. Never choose direct over request.
    if (item.modes.length !== 1) throw new Error("Give each tool a single mode on its Binding");
    const mode = item.modes[0];
    const summary = Object.freeze({ name, mode, description: item.description || item.summary });
    return [name, { item, summary }] as const;
  }));

  return {
    list: () => Array.from(entries.values(), entry => entry.summary),
    describe(name: string) {
      const entry = entries.get(name);
      if (!entry) return;
      const { inputSchema, reads, changes } = entry.item;
      return { ...entry.summary, inputSchema, reads, changes };
    },
    async invoke(name: string, input?: unknown): Promise<ToolReply> {
      const entry = entries.get(name);
      const interaction = entry && binding.resolve(entry.item.interactionId);
      if (!entry || !interaction) return { kind: "unavailable", certainty: "not-started" };
      const { mode } = entry.summary;
      const { inputArity, inputSchema } = entry.item;
      // Models send {} for a tool with no arguments. Reject unexpected fields.
      try {
        if (!inputArity && input !== undefined && validateSchemaValue(inputSchema, normalizeJson(input)).length) {
          return { kind: "invalid", certainty: "not-started" };
        }
      } catch {
        return { kind: "invalid", certainty: "not-started" };
      }
      try {
        const { result, certainty } = await binding.invoke({ interaction, mode, input: inputArity ? input : null }, context);
        switch (result.kind) {
          case "returned": return { kind: "ok", value: result.value, certainty };
          case "proposed": {
            const p = result.proposal;
            if (!p || typeof p !== "object" || !("id" in p) || !("proposalDigest" in p) ||
                typeof p.id !== "string" || typeof p.proposalDigest !== "string") {
              return { kind: "fault", certainty: "unknown" };
            }
            return { kind: "requested", certainty, reference: { id: p.id, digest: p.proposalDigest } };
          }
          case "denied": return { kind: "denied", certainty };
          case "declared-error": return { kind: result.kind, code: result.code, certainty };
          case "fault": return { kind: result.cause === "invalid-input" ? "invalid" : "fault", certainty };
        }
      } catch {
        // An interrupted invocation may have taken effect. Never retry it automatically.
        return { kind: "fault", certainty: "unknown" };
      }
    },
  };
}

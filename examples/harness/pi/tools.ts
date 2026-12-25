import type { DiscoveryCatalog, HarnessClient, HarnessEnvelope } from "@foxworth/boundary/harness";
import type { JsonValue } from "@foxworth/boundary/program";

type Progress = {
  content: { type: "text"; text: string }[];
  details: { toolCallId: string; requestId: string };
};

/** One Pi session, one scoped catalog, one pinned client. Recreate on principal changes. */
export function piTools(catalog: DiscoveryCatalog, client: Pick<HarnessClient, "invoke">) {
  const lifetime = new AbortController();
  const names = new Set<string>();
  const customTools = catalog.listCore().flatMap(summary => {
    const detail = catalog.describe(summary.interactionId);
    if (!detail || detail.ownerOnly) return [];
    return detail.modes.map(mode => {
      const suffix = detail.modes.length > 1 ? `_${mode}` : "";
      const name = `${detail.name}${suffix}`.replace(/[^a-zA-Z0-9_-]/gu, "_");
      if (names.has(name)) throw new Error(`Duplicate Pi tool ${name}`);
      names.add(name);
      return {
        name,
        label: detail.summary,
        description: `${detail.description} (${mode})`,
        parameters: structuredClone(detail.inputSchema),
        async execute(toolCallId: string, params: JsonValue, signal?: AbortSignal, onUpdate?: (event: Progress) => void) {
          const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
          active.throwIfAborted();
          const requestId = crypto.randomUUID();
          const details = { toolCallId, requestId };
          onUpdate?.({ content: [{ type: "text", text: `Calling ${name}` }], details });
          let envelope: HarnessEnvelope;
          try {
            envelope = await client.invoke(detail.interactionId, detail.inputArity ? params : undefined, {
              mode, requestId, signal: active,
            });
          } catch (error) {
            if (!(error instanceof Error && error.name === "HarnessInvocationError" && "envelope" in error)) throw error;
            envelope = error.envelope as HarnessEnvelope;
          }
          // A completed call from a retired session cannot enter a subsequent turn.
          lifetime.signal.throwIfAborted();
          const text = envelope.ok ? JSON.stringify(envelope.value) : envelope.error.message;
          return {
            content: [{ type: "text" as const, text: `${envelope.delivery} · ${requestId}\n${text}` }],
            details: { ...details, envelope },
          };
        },
      };
    });
  });
  return {
    customTools,
    /** Limit this session to a subset of the tools already registered with Pi. */
    activate(session: { setActiveToolsByName(names: string[]): void }, selected: readonly string[]) {
      lifetime.signal.throwIfAborted();
      if (selected.some(name => !names.has(name))) throw new Error("Unknown Pi tool");
      session.setActiveToolsByName([...selected]);
    },
    dispose: () => lifetime.abort(),
  };
}

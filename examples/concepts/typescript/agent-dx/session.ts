import { createInterface } from "node:readline";
import { current as todo } from "../../../apps/typescript/todo-multisurface/fixture";
import { current as folio } from "../../../apps/typescript/document-workspace/dev/fixture";
import { editor, reader } from "../../../apps/typescript/document-workspace/dev/behaviors";
import { toolsFor } from "./tools";
import { folioTools, type Review } from "./folio";

// Only the host can supply a human reviewer. The standalone stdin demo cannot approve drafts.
export async function runSession(review?: Review) {
  const board = await todo(() => {});
  try {
    const workspace = await folio(() => {});
    try {
      const { agentBinding, agentContext, screenCaller, screenContext } = board.subject;
      const { binding, readBinding } = workspace.subject;
      const key = { id: "doc-1" } as const;
      let concurrent = process.argv.includes("--conflict");
      const tools = {
        todo: toolsFor(agentBinding, agentContext),
        folio: await folioTools(binding, review && (async draft => {
          const decision = await review(draft);
          if (concurrent && decision === "Apply") {
            concurrent = false;
            const other = binding.connect().direct;
            const doc = await other.get(key, editor);
            await other.save({ ...key, title: doc.title, body: doc.body + " Keep the budget appendix.",
              expectedRevision: doc.revision }, editor);
          }
          return decision;
        })),
      };
      const lines = createInterface({ input: process.stdin });
      for await (const line of lines) {
        if (line === "done") break;
        let call;
        try { call = JSON.parse(line); } catch { /* Reject malformed input before selecting a tool. */ }
        if (call?.app !== "todo" && call?.app !== "folio") {
          console.log(JSON.stringify({ kind: "invalid", certainty: "not-started" }));
          continue;
        }
        const { app, method, name, input } = call;
        const surface = tools[app as keyof typeof tools];
        const reply = method === "list" ? surface.list()
          : method === "describe" ? surface.describe(name)
          : method === "invoke" ? await surface.invoke(name, input) : undefined;
        console.log(JSON.stringify(reply ?? { kind: "unavailable", certainty: "not-started" }));
      }
      const viewer = readBinding.connect().direct;
      const status = await viewer.publicationStatus(key, reader);
      console.log(JSON.stringify({
        screen: await screenCaller.direct.list(screenContext),
        reader: await viewer.get(key, reader),
        review: status.proposals.map(({ id, digest, state, revision }) => ({ id, digest, state, revision })),
        published: status.published !== null,
      }));
    } finally {
      await workspace.dispose?.();
    }
  } finally {
    await board.dispose?.();
  }
}
if (import.meta.main) {
  try { await runSession(); }
  finally { process.stdin.destroy(); }
}

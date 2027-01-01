import { randomUUID } from "node:crypto";
import { admitAll, pickProjection, restrictBinding } from "@foxworth/boundary";
import { compileZodSchema } from "@foxworth/boundary/program/zod";
import { editor } from "../../../apps/typescript/document-workspace/dev/behaviors";
import { documentSchemas, projection, type DocumentHost } from "../../../apps/typescript/document-workspace/lib/document-host";
import { DocumentRoom } from "../../../apps/typescript/document-workspace/lib/room-store";
import type { RoomDraft, RoomTool } from "../../../apps/typescript/document-workspace/lib/room-types";
import { toolsFor, type ToolReply } from "./tools";

// A trusted host supplies the human decision separately from the agent protocol.
export type Review = (draft: Readonly<RoomDraft>) => Promise<"Apply" | "Keep as draft">;
type Reply = ToolReply | {
  kind: "drafted"; certainty: "not-started"; draft: Pick<RoomDraft, "id" | "expectedRevision">;
};
const draftInput = documentSchemas.save.omit({ richText: true });
const draft = {
  name: "draft", mode: "draft",
  description: "Propose an edit against the revision you read. Only a human can apply this exact draft.",
};
const key = { id: "doc-1" } as const;
const assistant = { ...editor, assistantAgent: "editor", assistantMaySave: false } as const;
const reconcile = "Read publicationStatus and check existing proposals and the saved revision before another request.";

/** The demo uses an in-memory room and the same approval and one-attempt rules as the workspace. */
export async function folioTools(binding: DocumentHost["binding"], review?: Review) {
  const restricted = restrictBinding(binding, {
    projection: pickProjection(projection, "get", "publicationStatus", "publish"), admit: admitAll,
  });
  if (restricted.status !== "bound") throw new Error("The agent needs a restricted Folio binding");
  const tools = toolsFor(restricted.binding, assistant);
  const viewer = restricted.binding.connect().direct;
  const room = await DocumentRoom.open({ read: async () => undefined, write: async () => {} });
  const message = { text: "Review this draft", model: "fixture", allowSave: false };
  let checkStatus = false;
  let reviewing = false;

  async function propose(input: unknown): Promise<Reply> {
    const parsed = draftInput.safeParse(input);
    if (!parsed.success) return { kind: "invalid", certainty: "not-started" };
    const { title, body, expectedRevision } = parsed.data;
    if (room.snapshot().messages.some(m => m.tools.some(t => t.state === "uncertain"))) {
      return { kind: "denied", certainty: "not-started", hint: "A save is uncertain. Inspect the document with a human." };
    }
    const current = await viewer.get(key, assistant);
    const richText = current.revision === expectedRevision && current.body === body ? current.richText : undefined;
    await room.submit(editor, { ...message, id: randomUUID() });
    await room.work(async turn => {
      const id = await turn.begin("editor");
      await turn.draft(id, { id: randomUUID(), title, body, expectedRevision, ...(richText && { richText }) });
      await turn.ask(id, { kind: "approval", prompt: "Apply this draft?", options: ["Apply", "Keep as draft"] }, "editor");
      await turn.finish(id);
    });
    const question = room.snapshot().messages.findLast(m => m.question?.state === "pending")?.question;
    if (!question?.work.draft) return { kind: "denied", certainty: "not-started" };
    if (!review) return {
      kind: "drafted", certainty: "not-started",
      draft: { id: question.work.draft.id, expectedRevision },
    };
    const value = await review(Object.freeze(question.work.draft));
    await room.submit(editor, { ...message, id: randomUUID(), answer: { questionId: question.id, value } });
    let reply: ToolReply = { kind: "denied", certainty: "not-started" };
    await room.work(async turn => {
      if (!turn.approvedDraft || !await turn.claimSave()) return;
      const { id, ...content } = turn.approvedDraft;
      const msg = await turn.begin("editor");
      const tool = { id, interaction: "documents.save", summary: "Apply the approved draft" };
      await turn.tool(msg, { ...tool, state: "running" });
      reply = { kind: "fault", certainty: "unknown" };
      const saved = await binding.connect().try.save({ ...content, ...key }, { ...turn.context, assistantAgent: "editor" });
      let state: RoomTool["state"];
      if (saved.kind === "ok") {
        reply = saved;
        state = "returned";
      } else if (saved.kind === "declared-error") {
        reply = { kind: saved.kind, code: saved.code, certainty: saved.certainty,
          hint: "Read the latest document, merge your changes and submit a new draft for approval." };
        state = "conflict";
      } else {
        reply = { kind: saved.kind, certainty: saved.certainty };
        state = saved.certainty === "unknown" ? "uncertain" : "rejected";
      }
      await turn.tool(msg, { ...tool, state });
      await turn.finish(msg);
    });
    return reply;
  }

  return {
    list: () => [...tools.list(), draft],
    describe: (name: string) => name === draft.name
      ? { ...draft, inputSchema: compileZodSchema(draftInput, "input", "draft").contract } : tools.describe(name),
    async invoke(name: string, input?: unknown): Promise<Reply> {
      if (name === draft.name) {
        if (reviewing) return { kind: "denied", certainty: "not-started" };
        reviewing = true;
        try { return await propose(input); }
        finally { reviewing = false; }
      }
      if (name === "publish" && checkStatus) return { kind: "denied", certainty: "not-started", hint: reconcile };
      const reply = await tools.invoke(name, input);
      if (name === "publicationStatus" && reply.kind === "ok") checkStatus = false;
      if (name === "publish" && reply.kind === "fault") {
        checkStatus = true;
        return { ...reply, hint: reconcile };
      }
      return reply;
    },
  };
}

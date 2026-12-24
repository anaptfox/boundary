import { z } from "zod";
import { zodSchemaAdapter } from "@foxworth/boundary/program/zod";
import { join } from "node:path";
import { contributeControlRequests } from "@foxworth/boundary/control/host";
import {
  bindProjection,
  admitAll,
  restrictBinding,
  compileInteractions,
  declaredInteractionError,
  defineInteraction,
  implementInteractions,
  installInteractions,
  projectInteractions,
  type Admission,
  type InteractionInstallation,
} from "@foxworth/boundary";
import { DocumentConflictError, readDocument, saveDocument } from "./documents";
import type { DemoContext } from "./context";
import { createPublicationControl, publicationActor, PublishInput, Published, PublicationStatus } from "./publication";

const DocumentSchema = z.strictObject({
  id: z.literal("doc-1"),
  title: z.string(),
  body: z.string(),
  revision: z.number().int().positive(),
});
const DocumentInput = z.strictObject({ id: z.literal("doc-1") });
const SaveInput = z.strictObject({
  id: z.literal("doc-1"),
  title: z.string().min(1),
  body: z.string().min(1),
  expectedRevision: z.number().int().positive(),
});
const Conflict = z.strictObject({ expectedRevision: z.number().int().positive(), actualRevision: z.number().int().positive() });
export const documentSchemas = { read: DocumentInput, save: SaveInput, publish: PublishInput } as const;

const interactions = {
  publish: defineInteraction({ id: "documents.publish", input: PublishInput, output: Published, reads: ["documents"], changes: ["publications"], description: "Request human review of an exact saved revision. This does not publish or approve." }),
  publicationStatus: defineInteraction({ id: "documents.publicationStatus", input: DocumentInput, output: PublicationStatus, reads: ["publications"], changes: [], description: "Read public publication progress without administrative authority." }),
  get: defineInteraction({
    id: "documents.get",
    input: DocumentInput,
    output: DocumentSchema,
    reads: ["documents"],
    changes: [],
    description: "Read the selected document.",
  }),
  save: defineInteraction({
    id: "documents.save",
    input: SaveInput,
    output: DocumentSchema,
    errors: { conflict: Conflict },
    reads: [],
    changes: ["documents"],
    description: "Save one selected document revision.",
  }),
} as const;

const compiled = compileInteractions(interactions, { schemas: [zodSchemaAdapter] });
let currentInstallation: InteractionInstallation<DemoContext>;
export const publications = await createPublicationControl({ interaction: compiled.handles.publish,
  installation: () => currentInstallation,
  database: process.env.BOUNDARY_FOLIO_PUBLICATIONS ?? join(process.env.BOUNDARY_FOLIO_DATA_DIR ?? "data", "publications.sqlite"),
  sourceRoot: import.meta.dirname,
  readDocument: async () => { const document = await readDocument("doc-1"); if (!document) throw new Error("Document not found"); return document; },
});
const implementations = implementInteractions<typeof interactions, DemoContext>(interactions, {
  publish() { throw new Error("Publication is available only through exact Control review"); },
  publicationStatus: (_input, context) => publications.view(context),
  async get(input, context) {
    if (input.id !== context.documentId) throw new Error("document is outside the session scope");
    const document = await readDocument(input.id);
    if (!document) throw new Error("document not found");
    return document;
  },
  async save(input, context) {
    if (input.id !== context.documentId || !context.canEdit) throw new Error("save is not allowed for this session");
    try {
      const saved = await saveDocument(input);
      return saved;
    } catch (error) {
      if (error instanceof DocumentConflictError) {
        throw declaredInteractionError(interactions.save, "conflict", {
          expectedRevision: input.expectedRevision,
          actualRevision: error.actualRevision,
        });
      }
      throw error;
    }
  },
});
const { installation } = installInteractions<typeof interactions, DemoContext>(compiled, {
  installationId: "folio:documents:plain-text",
  implementations,
  requests: contributeControlRequests(compiled, publications.requester, { publish: { interaction: compiled.handles.publish, control: publications.control, executionRealizationId: "folio:publish:execute:1", actor: publicationActor } }),
  realizationIds: {
    publish: { direct: "folio:publish:disabled", request: "folio:publish:request:1" },
    publicationStatus: { direct: "folio:publication-status:1" },
    get: { direct: "folio:documents.get:1" },
    save: { direct: "folio:documents.save:plain-text" },
  },
});
currentInstallation = installation;
export const projection = projectInteractions(compiled, {
  publish: { interaction: compiled.handles.publish, modes: ["request"] },
  publicationStatus: { interaction: compiled.handles.publicationStatus, modes: ["direct"] },
  get: { interaction: compiled.handles.get, modes: ["direct"] },
  save: { interaction: compiled.handles.save, modes: ["direct"] },
});
// A read-only agent gets its own Projection and a restricted Binding. Narrowing
// happens here, where it is enforced, not in a tool list a model happens to
// receive: an interaction absent from this Projection is absent from the
// Binding and cannot be reached through it at all.
export const readProjection = projectInteractions(compiled, {
  publicationStatus: { interaction: compiled.handles.publicationStatus, modes: ["direct"] },
  get: { interaction: compiled.handles.get, modes: ["direct"] },
});
const bindOptions: { admit: Admission<DemoContext> } = {
  admit: async ({ context, handle, input }) => {
    const id = (input as { id?: unknown }).id;
    let reason: string | undefined;
    if (context.delegation && context.delegation.workspace !== "folio") reason = "document is outside delegated workspace";
    if (handle.interactionId === "documents.save" && context.delegation && !context.delegation.mayDraft) reason = "this delegation is read-only";
    if (handle.interactionId === "documents.publish" && (!context.canEdit || (context.delegation && !context.delegation.mayDraft))) reason = "publication requests require editor scope";
    if (id !== context.documentId) reason = "document is outside session scope";
    if (handle.interactionId === "documents.save" && !context.canEdit) reason = "this demo session is read-only";
    return reason ? { decision: "deny", reason } : { decision: "allow" };
  },
};
const result = bindProjection(projection, installation, bindOptions);
if (result.status !== "bound") throw new Error("folio Binding was not realized");
export const binding = result.binding;
const readResult = restrictBinding(binding, { projection: readProjection, admit: admitAll });
if (readResult.status !== "bound") throw new Error("folio read Binding was not realized");
export const readBinding = readResult.binding;

import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseRichText } from "./rich-text";

export type Document = Readonly<{
  id: "doc-1";
  title: string;
  body: string;
  richText?: string;
  revision: number;
}>;

export class DocumentConflictError extends Error {
  constructor(readonly actualRevision: number) {
    super("document revision no longer matches");
  }
}

// Stores sharing this module must serialize the entire read/check/replace operation.
// This example assumes one writer process per data directory.
const pendingWrites = new Map<string, Promise<void>>();

export function createDocumentStore(directory?: string) {
  // The host supplies mutable data at runtime. Keep it out of the Next.js build.
  const dataDirectory = () => path.resolve(/* turbopackIgnore: true */ directory ?? process.env.BOUNDARY_FOLIO_DATA_DIR ?? "data");

  async function all(target: string): Promise<Document[]> {
    try {
      return JSON.parse(await readFile(target, "utf8")) as Document[];
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      return [{
        id: "doc-1",
        title: "Launch brief",
        body: "A persisted document shared by the two demo sessions.",
        revision: 1,
      }];
    }
  }

  async function readDocument(id: string): Promise<Document | undefined> {
    const documents = await all(path.join(dataDirectory(), "documents.json"));
    return documents.find((document) => document.id === id);
  }

  async function saveDocument(
    input: Pick<Document, "id" | "title" | "body" | "richText"> & Readonly<{ expectedRevision: number }>,
  ): Promise<Document> {
    const rich = input.richText === undefined ? undefined : parseRichText(input.richText);
    if (input.richText !== undefined && !rich) throw new Error("invalid rich text");
    const root = dataDirectory();
    await mkdir(root, { recursive: true });
    const target = path.join(await realpath(/* turbopackIgnore: true */ root), "documents.json");
    const previous = pendingWrites.get(target);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    pendingWrites.set(target, pending);
    await previous;
    try {
      const documents = await all(target);
      const index = documents.findIndex((document) => document.id === input.id);
      if (index < 0) throw new Error("document not found");
      const current = documents[index]!;
      if (current.revision !== input.expectedRevision) {
        throw new DocumentConflictError(current.revision);
      }
      const next: Document = Object.freeze({
        id: input.id,
        title: input.title,
        body: rich?.body ?? input.body,
        ...(rich ? { richText: JSON.stringify(rich.json) } : {}),
        revision: current.revision + 1,
      });
      documents[index] = next;
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(documents, null, 2)}\n`, "utf8");
        await rename(temporary, target);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      return next;
    } finally {
      release();
      if (pendingWrites.get(target) === pending) pendingWrites.delete(target);
    }
  }

  return { readDocument, saveDocument };
}

export type DocumentStore = ReturnType<typeof createDocumentStore>;
export const { readDocument, saveDocument } = createDocumentStore();

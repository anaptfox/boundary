import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createDocumentStore, DocumentConflictError } from "../../examples/apps/typescript/document-workspace/lib/documents";

it.each(["same path", "directory alias"])("serializes competing Folio stores on the %s", async mode => {
  const root = await mkdtemp(path.join(tmpdir(), "boundary-folio-shared-"));
  try {
    const alias = path.join(root, "alias");
    const directory = path.join(root, "data");
    if (mode === "directory alias") {
      await mkdir(directory);
      await symlink(directory, alias, "junction");
    }
    const a = createDocumentStore(directory);
    const b = createDocumentStore(mode === "same path" ? directory : alias);
    const input = { id: "doc-1", title: "Draft", expectedRevision: 1 } as const;
    const outcomes = await Promise.allSettled([
      a.saveDocument({ ...input, body: "First" }),
      b.saveDocument({ ...input, body: "Second" }),
    ]);
    const saved = outcomes.find(result => result.status === "fulfilled");
    const conflict = outcomes.find(result => result.status === "rejected");
    expect(conflict?.reason).toBeInstanceOf(DocumentConflictError);
    expect(conflict?.reason.actualRevision).toBe(2);
    expect(saved?.value.revision).toBe(2);
    expect(await a.readDocument(input.id)).toEqual(saved?.value);
    expect(await b.readDocument(input.id)).toEqual(saved?.value);

    const next = await b.saveDocument({ ...input, body: "Third", expectedRevision: 2 });
    expect(next.revision).toBe(3);
    expect(await a.readDocument(input.id)).toEqual(next);
    expect(await readdir(directory)).toEqual(["documents.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

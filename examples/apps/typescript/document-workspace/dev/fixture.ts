import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineFixture } from "@foxworth/boundary/devtools";
import { createDocumentHost } from "../lib/document-host";
import { createDocumentStore, type DocumentStore } from "../lib/documents";
import { editor, reader } from "./behaviors";

export function folioFixture(
  replacement?: { id: string; wrap(store: DocumentStore): DocumentStore },
) {
  return defineFixture(async ({ tap, caller, defer }) => {
    const directory = await mkdtemp(join(tmpdir(), "boundary-folio-devtools-"));
    defer(() => rm(directory, { recursive: true, force: true }));
    const store = createDocumentStore(directory);
    const host = await createDocumentHost({
      store: replacement ? replacement.wrap(store) : store,
      database: join(directory, "reviews.sqlite"),
      sourceRoot: fileURLToPath(new URL("../", import.meta.url)),
      saveRealization: replacement?.id,
      tap,
    });
    defer(() => host.publications.close());
    return {
      subject: host,
      callers: {
        editor: caller(host.binding, editor),
        reader: caller(host.readBinding, reader),
      },
    };
  });
}

export const current = folioFixture();

// Negative control. Persist a new revision and title but silently retain the old body.
export const staleBody = folioFixture({
  id: "folio:save:stale-body",
  wrap: store => ({
    ...store,
    async saveDocument(input) {
      const previous = await store.readDocument(input.id);
      if (!previous) throw new Error("Missing fixture document");
      const saved = await store.saveDocument({ ...input, body: previous.body, richText: undefined });
      return { ...saved, body: input.body };
    },
  }),
});

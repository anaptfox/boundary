import { folioFixture } from "./fixture";

// Negative control. The reply and reader agree on the old body at a new revision.
export const consistentLie = folioFixture({
  id: "folio:save:consistent-lie",
  wrap: store => ({
    ...store,
    async saveDocument(input) {
      const previous = await store.readDocument(input.id);
      if (!previous) throw new Error("Missing fixture document");
      return store.saveDocument({ ...input, body: previous.body, richText: previous.richText });
    },
  }),
});

// Equal strings hide a handler that crosses the two fields.
export const swapped = folioFixture({
  id: "folio:save:swapped",
  wrap: store => ({
    ...store,
    saveDocument: input =>
      store.saveDocument({ ...input, title: input.body, body: input.title, richText: undefined }),
  }),
});

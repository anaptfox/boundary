import { readbacks } from "./readbacks.generated";

export const rules = [
  readbacks["editor.save.reader.get"].expect({
    requestedDocument: ({ input, seen }) => seen.id === input.id,
    savedBody: ({ input, seen }) => seen.body === input.body,
    savedTitle: ({ input, seen }) => seen.title === input.title,
    nextRevision: ({ input, seen }) => seen.revision === input.expectedRevision + 1,
  }),
];

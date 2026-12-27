// Generated from declared contracts and call order. Review inputs and assertions.
import { sampledReadback, type FixtureSubject } from "@foxworth/boundary/devtools";
import type { current as fixture } from "./fixture";
type Subject = FixtureSubject<typeof fixture.cases>;

export const readbacks = {
  "editor.save.reader.get": sampledReadback("editor.save.reader.get", async (app: Subject) => {
    const draft = {"body":"sample body","id":"doc-1","title":"sample title"} as const;
    const previous = await app.reader.direct.get({ id: draft.id }, ...app.reader.contextArgs);
    return { previous, input: { ...draft, expectedRevision: previous.revision } };
  }, async (app, { input }) => {
    const reply = await app.editor.direct.save(input, ...app.editor.contextArgs);
    const seen = await app.reader.direct.get({ id: input.id }, ...app.reader.contextArgs);
    return { input, reply, seen };
  }, {
    body: ({ reply, seen }) => seen?.body === reply.body,
    id: ({ reply, seen }) => seen?.id === reply.id,
    revision: ({ reply, seen }) => seen?.revision === reply.revision,
    title: ({ reply, seen }) => seen?.title === reply.title,
  }),
} as const;

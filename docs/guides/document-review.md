---
title: "One document, two callers"
description: "A contributor suggests an edit and an editor accepts it, with stale edits and self-review refused."
---

# One document, two callers

Sam can read a document and suggest edits. Only Alex, the editor, can accept
them. Both work on the same document in one process.

`createHost` from `@foxworth/boundary` connects the same handlers to two
different interfaces.

<!-- snippet:examples/snippets/typescript/document-review.ts#hero-host -->
```ts
const host = createHost(reviewInteractions, {
  installationId: "review:local:1",
  realizationVersion: "release-1",
  handlers: application.handlers,
  callers: {
    contributor: {
      direct: ["read", "suggest"],
      admit: (actor: ReviewActor) => actor.kind === "contributor",
    },
    editor: {
      direct: ["read", "suggest", "accept"],
      admit: (actor: ReviewActor) => actor.kind === "editor",
    },
  },
});
```

Sam’s interface has no `accept` method. What if Sam tries the editor’s
interface? We can try both identities locally. A server would derive the actor
from an authenticated session.

<!-- snippet:examples/snippets/typescript/document-review.ts#hero-calls -->
```ts
const sam = { id: "sam", kind: "contributor" } as const;
const alex = { id: "alex", kind: "editor" } as const;

const doc = await host.callers.contributor.read(sam);
const suggestion = await host.callers.contributor.suggest(
  { id: "s1", text: "Launch on Tuesday.", basedOnRevision: doc.revision },
  sam,
);

const input = { suggestionId: suggestion.id };
const attempt = await host.tryCallers.editor.accept(input, sam);
const beforeAcceptance = application.store.read();
const afterAcceptance = await host.callers.editor.accept(input, alex);
```

Sam gets `denied` before the handler runs. The document still says “Launch on
Friday” at revision 0. Alex’s call changes it to “Launch on Tuesday” at revision 1.

Use `host.callers` to get the value or throw. Use `host.tryCallers` to handle
`ok`, `denied`, `declared-error` and `fault` as typed outcomes.

## Changing a contract

The [contract for `suggest`](../../examples/snippets/typescript/document-review-interactions.ts)
says it can read the document and change the suggestions.

<!-- snippet:examples/snippets/typescript/document-review-interactions.ts#hero-suggest -->
```ts
const suggest = defineInteraction({
  id: "document.suggest",
  input: Suggestion,
  output: Suggestion,
  errors: { reviewRejected },
  reads: ["document", "suggestions"],
  changes: ["suggestions"],
});
```

Suppose an update declares that `suggest` can also change the document.
The name and schemas still match. Boundary refuses to bind the existing
contributor interface to that implementation because it would allow a wider
write. [The test](../../tests/typescript/document-review-docs.test.ts) checks that
no handler ran.

The [application](../../examples/snippets/typescript/document-review-store.ts) rejects
stale revisions and self-review. Application tests must still verify that the
[handlers](../../examples/snippets/typescript/document-review-host.ts) stay within
their [declared writes](../concepts/guarantees.md).

## The pieces underneath

`createHost` builds these pieces for you. Work with them [directly](./adding-a-caller.md)
when callers and implementations change independently.

```text
Definitions → Program → Projection ───┐
                                      ├→ Binding → Caller
Handlers ─────────────→ Installation ─┘
```

A **Program** holds the compiled contracts. A **Projection** selects actions
and modes. A **Binding** connects that selection to a compatible **Installation**
of live handlers. Existing callers stay on their original installation until
you explicitly replace their connection.

## Run it

From a checkout with the workspace dependencies installed:

```console
pnpm exec tsx examples/snippets/typescript/document-review.ts
```

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-sand.svg">
  <img src="assets/brand/logo-ink.svg" alt="Boundary" width="420">
</picture>
</h1>

**Define your application's actions once. Give each caller the interface it needs.**

Boundary is a TypeScript and Rust library for defining typed, inspectable action
contracts. It checks compatibility when you connect handlers and applies your
admission rules on every call.

![A line is drawn around the actions each caller can use. An agent's call to preview succeeds, its call to promote is denied at the line, and the owner's call to promote succeeds.](assets/brand/boundary.gif)

## One document, two callers

Sam can read a document and suggest edits. Only Alex, the editor, can accept
them. Both work on the same document in one process.

[Run the example](#run-it-locally) to see how `createHost` from
`@foxworth/boundary` connects the same handlers to two different interfaces.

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

## What Boundary checks

The [contract for `suggest`](./examples/snippets/typescript/document-review-interactions.ts)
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
write. [The test](./tests/typescript/document-review-docs.test.ts) checks that
no handler ran.

| When | What gets checked |
| --- | --- |
| Selecting actions | Each caller gets only the actions and modes you choose. |
| Connecting handlers | Every selected contract must match a compatible implementation. The whole connection succeeds or fails together. |
| Calling an action | Boundary checks admission and validates input before dispatch. It checks returned values against the declared contract. |

The [application](./examples/snippets/typescript/document-review-store.ts) rejects
stale revisions and self-review. Application tests must still verify that the
[handlers](./examples/snippets/typescript/document-review-host.ts) stay within
their [declared writes](./docs/concepts/guarantees.md).

## How it works

`createHost` builds these pieces for you. Work with them [directly](./docs/guides/adding-a-caller.md)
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

## When an action needs approval

In the document example, accepting a suggestion is an ordinary editor action.
For a separate review and execution process, [Control](./docs/guides/controlled-effects.md)
lets a caller request a change without receiving permission to execute it.

Try the [shortlist example](./examples/concepts/typescript/checked-review/README.md)
after installing the workspace dependencies.

```console
pnpm exec tsx examples/concepts/typescript/checked-review/run.ts
```

The host writes once after approval. The example drops the reply, so the
caller sees `unknown`. A read using the original proposal ID and digest finds
the receipt and confirms `saved`. Without that receipt, the result stays `unknown`.

## Build on the same contracts

- [Shared views](./docs/guides/humans-and-agents.md#make-shared-updates-truthful) use declared reads and changes to refresh affected views when your host delivers observations.
- [Plans](./docs/spec/07-plans.md) check every step against a Binding before the first step runs.
- [Handoff](./docs/reference/handoff.md) carries checked calls across processes. Start with [HTTP sessions](./docs/guides/remote-session.md) or supply a transport.
- [Boundary Telemetry](./docs/spec/08-seam-facts-and-bounds.md#zero-payload-seam-facts-and-audit-separation) counts outcomes and reports gaps in coverage without collecting call inputs or outputs. Import it from `@foxworth/boundary/telemetry` or turn on the Rust `telemetry` feature.

## TypeScript and Rust

- The [TypeScript SDK](./packages/README.md) has no required npm runtime dependencies. Use built-in `b.*` schemas or opt into [Zod](./docs/guides/portable-schemas.md).
- The [Rust implementation](./docs/reference/rust.md) runs independently and offers a [C ABI](./docs/guides/native-embedding.md).

Both implementations run [shared conformance cases](./docs/reference/rust.md#shared-evidence).

## Run it locally

Run the [document review](./examples/snippets/typescript/document-review.ts)
from a [source checkout](./docs/concepts/current-status.md) using the versions
in [.node-version](./.node-version) and [package.json](./package.json).

```console
pnpm install --frozen-lockfile
pnpm exec tsx examples/snippets/typescript/document-review.ts
```

To use Boundary in another project, [pack and verify a local snapshot](./docs/guides/local-consumers.md).
For Rust, follow the [native quickstart](./docs/reference/rust.md#start-here).

## Related libraries

The document review runs with Boundary alone. Add these libraries as needed.

| Goal | Library |
| --- | --- |
| Serve a Binding through a local daemon or TypeScript MCP server with scoped grants and discovery | [Harness](./packages/harness/README.md) (`@foxworth/boundary/harness`, `@foxworth/boundary/harness/mcp`) |
| Run a WebAssembly component from a TypeScript host | [Sigil component adapter](./docs/guides/plugins.md) (`@foxworth/sigil-component`) |
| Read an Automerge snapshot in a Float application | [Float integration](./docs/guides/local-consumers.md#upgrading-integrations) (`@foxworth/float/automerge`) |

[Browser WebMCP](./docs/reference/adapters.md#webmcp--foxworthboundarywebmcp)
and [native Rust MCP](./crates/boundary/docs/mcp.md) are part of Boundary.

## Documentation

[Tutorial](./docs/guides/getting-started.md) · [Frameworks](./docs/README.md#native-application-guides) · [All guides](./docs/README.md) · [Specification](./docs/spec/README.md)

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

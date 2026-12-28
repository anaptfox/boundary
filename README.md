<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-sand.svg">
  <img src="assets/brand/logo-ink.svg" alt="Boundary" width="420">
</picture>
</h1>

**Define your app's actions once. Give every caller its own interface.**

Your dashboard, CLI and AI agent shouldn't all be able to do the same things.
With Boundary, you choose what each one gets, and every call is checked before
your code runs. Boundary has native TypeScript and Rust libraries, with
[experimental Blood support](./docs/guides/blood.md).

[![A line is drawn around the actions each caller can use. An agent's call to preview succeeds, its call to promote is denied at the line, and the owner's call to promote succeeds.](assets/brand/boundary.gif)](assets/brand/boundary.mp4)

## One app, four callers

This is the app in the film. It has nine actions, and each caller gets the ones
you list.

<!-- snippet:examples/snippets/typescript/deploy-app.ts#host -->
```ts
const host = createHost(actions, {
  installationId: "deploy:local:1",
  realizationVersion: "release-1",
  handlers,
  callers: {
    dashboard: { direct: ["read", "logs", "metrics"], admit: isDashboard },
    cli: { direct: ["read", "preview", "promote", "rollback"], admit: isCli },
    agent: { direct: ["read", "logs", "preview"], admit: isAgent },
    owner: {
      direct: [
        "read", "logs", "metrics", "preview", "promote",
        "rollback", "domains", "secrets", "remove",
      ],
      admit: isOwner,
    },
  },
});
```

The agent's interface has no `promote`. If the agent gets hold of the owner's
interface instead, `admit` turns it away:

<!-- snippet:examples/snippets/typescript/deploy-app.ts#calls -->
```ts
const previewed = await host.tryCallers.agent.preview(agent);
const refused = await host.tryCallers.owner.promote(agent);
const stillLive = app.production;
const promoted = await host.tryCallers.owner.promote(owner);
```

The first call returns `ok`. The second returns `denied`, the handler never
runs, and production stays on `v1`. The third returns `ok`, and production moves
to `v2`.

`tryCallers` returns every outcome as a typed value: `ok`, `denied`,
`declared-error` or `fault`. Use `host.callers` to get the value or throw.

Here the agent and owner are plain objects. In a real app, work out who is
calling from an authenticated session.

## Try it

Boundary isn't on npm or crates.io yet, so run it from a checkout. You need the
Node version in [.node-version](./.node-version) and pnpm.

```console
git clone https://github.com/anaptfox/boundary.git
cd boundary
pnpm install --frozen-lockfile
pnpm exec tsx examples/snippets/typescript/deploy-app.ts
```

- [Install a local package](./docs/guides/local-consumers.md) in your project.
- [Build a thumbnail tool](./docs/guides/getting-started.md) step by step.
- [Run the same deploy app from Blood](./docs/guides/blood.md) with `just example-blood` and Blood 0.0.19.
- [Start with Rust](./docs/reference/rust.md#start-here).

## What gets checked

Each action says what it takes, what it returns, and what it reads and changes.

<!-- snippet:examples/snippets/typescript/deploy-app.ts#action -->
```ts
const promote = defineInteraction({
  id: "app.promote",
  output: Version,
  reads: ["previews"],
  changes: ["production"],
});
```

| When | What Boundary checks |
| --- | --- |
| You choose a caller's actions | The caller gets only the actions you list. |
| You connect your handlers | Every action has a compatible handler, or nothing connects. |
| Someone makes a call | The caller is admitted and the input is valid before your handler runs. The result must match what you declared. |

If a new version of `preview` declares that it also changes production, Boundary
[refuses to connect the agent to it](./tests/typescript/deploy-app-docs.test.ts).

Boundary can't see inside your handlers. If one writes somewhere it didn't
declare, your own tests have to catch it. See
[what is guaranteed and what isn't](./docs/concepts/guarantees.md).

## When an action needs approval

Some actions should wait for a person. [Control](./docs/guides/controlled-effects.md)
lets a caller ask for a change without being able to make it, and keeps a record
so you can find out what happened if the reply gets lost.
[Try the example](./examples/concepts/typescript/checked-review/README.md).

## What's included

The core has no required npm dependencies. Import only the parts you use.

| To do this | Use |
| --- | --- |
| Call your app over HTTP | [`/http` and `/client`](./docs/guides/remote-session.md) |
| Build a React interface | [`/react`](./docs/reference/adapters.md#react--foxworthboundaryreact) |
| Give tools to AI agents over MCP | [`/harness/mcp`](./docs/guides/harness.md) |
| Offer tools to an agent in the browser | [`/webmcp`](./docs/reference/adapters.md#webmcp--foxworthboundarywebmcp) |
| Run a local server with scoped access | [`/harness`](./packages/harness/README.md) |
| Connect Next, Hono, Vite, Electron or Durable Objects | [Framework guides](./docs/README.md#native-application-guides) |
| Check a multi-step plan before it starts | [`/plan`](./docs/spec/07-plans.md) |
| Count outcomes without collecting inputs or outputs | [`/telemetry`](./docs/spec/08-seam-facts-and-bounds.md#zero-payload-seam-facts-and-audit-separation) |
| Generate a Blood caller or run a Blood host | [Experimental Blood examples](./docs/guides/blood.md#what-you-can-run) |
| Use it from Rust, C or C++ | [Rust](./docs/reference/rust.md) and the [C ABI](./docs/guides/native-embedding.md) |

## How it's tested

TypeScript and Rust are separate implementations, and neither calls the other.
Both run the same [shared test cases](./docs/reference/rust.md#shared-evidence),
which cover specific rules and don't promise that every feature exists in both.
The [Blood tests](./docs/guides/blood.md#test-the-integration) run one compiled
caller against both hosts and a TypeScript client against a Blood host.

The core rules also have [Lean proofs](./math/README.md). They prove the model
of each rule, and selected cases are checked against both libraries. They don't
prove the libraries free of bugs.

## Documentation

[Learn Boundary](./docs/README.md) · [A longer example](./docs/guides/document-review.md) · [How it works](./docs/concepts/system-map.md) · [Specification](./docs/spec/README.md) · [Changelog](./docs/CHANGELOG.md)

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

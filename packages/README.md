# @foxworth/boundary

**Define your app's actions once. Give every caller its own interface.**

You choose which actions your dashboard, CLI and AI agent each get, and Boundary
checks every call before your code runs.

```ts
import { b, createHost, defineInteraction } from "@foxworth/boundary";

const Version = b.object({ version: b.string() });
const actions = {
  preview: defineInteraction({ id: "app.preview", output: Version, reads: ["app"], changes: ["previews"] }),
  promote: defineInteraction({ id: "app.promote", output: Version, reads: ["previews"], changes: ["production"] }),
};
type Who = { kind: "agent" | "owner" };

const host = createHost(actions, {
  installationId: "deploy:local:1",
  realizationVersion: "release-1",
  handlers: {
    preview: (_who: Who) => ({ version: "v2" }),
    promote: (_who: Who) => ({ version: "v2" }),
  },
  callers: {
    agent: { direct: ["preview"], admit: (who: Who) => who.kind === "agent" },
    owner: { direct: ["preview", "promote"], admit: (who: Who) => who.kind === "owner" },
  },
});

await host.tryCallers.agent.preview({ kind: "agent" }); // ok
await host.tryCallers.owner.promote({ kind: "agent" }); // denied
await host.tryCallers.owner.promote({ kind: "owner" }); // ok
```

There are no required npm dependencies. See the [project README](../README.md)
for the full example and the [guides](../docs/README.md) for HTTP, React, MCP and
framework support.

## Using it

Use one SDK instance across your application and libraries. The built-in
`b.*` schemas and `portableSchema` run without optional peers. For Zod,
install `zod` and pass `schemas: [zodSchemaAdapter]` to `createHost` or
`compileInteractions`. Import the adapter from `@foxworth/boundary/program/zod`.
React, framework and Electron integrations load their peers on demand.

Boundary includes browser WebMCP. TypeScript MCP servers use
`@foxworth/boundary/harness/mcp`. Float applications can read Automerge snapshots
through `@foxworth/float/automerge`.

The browser [interaction inspector](../docs/guides/interaction-inspector.md) displays a selected Binding and invokes through a host-owned transport.

## Subpath ownership

Generated from the `exports` map by `node scripts/check/docs.mjs --write`; the
docs check fails when it drifts.

<!-- subpaths:start -->
| Import | Owner | Source |
| --- | --- | --- |
| `@foxworth/boundary` | `core/host` | `core/host/index.ts` |
| `@foxworth/boundary/artifact` | `core/artifact` | `core/artifact/index.ts` |
| `@foxworth/boundary/build` | `core/host` | `core/host/build/index.ts` |
| `@foxworth/boundary/bus` | `discovery/bus` | `discovery/bus/index.ts` |
| `@foxworth/boundary/client` | `callers/client` | `callers/client/index.ts` |
| `@foxworth/boundary/cloudflare` | `adapters/cloudflare` | `adapters/cloudflare/index.ts` |
| `@foxworth/boundary/control` | `core/control` | `core/control/index.ts` |
| `@foxworth/boundary/control/host` | `core/control` | `core/control/host.ts` |
| `@foxworth/boundary/devtools` | `core/devtools` | `core/devtools/index.ts` |
| `@foxworth/boundary/drafts` | `core/drafts` | `core/drafts/index.ts` |
| `@foxworth/boundary/electron` | `adapters/electron` | `adapters/electron/index.ts` |
| `@foxworth/boundary/electron/ipc` | `adapters/electron` | `adapters/electron/ipc.ts` |
| `@foxworth/boundary/frameworks/hono` | `adapters/frameworks` | `adapters/frameworks/hono.ts` |
| `@foxworth/boundary/frameworks/next` | `adapters/frameworks` | `adapters/frameworks/next.ts` |
| `@foxworth/boundary/frameworks/trpc` | `adapters/frameworks` | `adapters/frameworks/trpc.ts` |
| `@foxworth/boundary/frameworks/vite` | `adapters/frameworks` | `adapters/frameworks/vite.ts` |
| `@foxworth/boundary/handoff` | `core/handoff` | `core/handoff/index.ts` |
| `@foxworth/boundary/harness` | `harness` | `harness/core/index.ts` |
| `@foxworth/boundary/harness/electron` | `harness` | `harness/electron/index.ts` |
| `@foxworth/boundary/harness/mcp` | `harness` | `harness/mcp/index.ts` |
| `@foxworth/boundary/harness/node` | `harness` | `harness/node/index.ts` |
| `@foxworth/boundary/harness/telemetry` | `harness` | `harness/telemetry/index.ts` |
| `@foxworth/boundary/http` | `adapters/http` | `adapters/http/index.ts` |
| `@foxworth/boundary/http/node` | `adapters/http` | `adapters/http/node.ts` |
| `@foxworth/boundary/inspector` | `callers/inspector` | `callers/inspector/index.ts` |
| `@foxworth/boundary/observations` | `core/host` | `core/host/observations/index.ts` |
| `@foxworth/boundary/plan` | `core/plan` | `core/plan/index.ts` |
| `@foxworth/boundary/program` | `core/program` | `core/program/index.ts` |
| `@foxworth/boundary/program/zod` | `core/program` | `core/program/zod.ts` |
| `@foxworth/boundary/reach` | `discovery/reach` | `discovery/reach/index.ts` |
| `@foxworth/boundary/react` | `callers/react` | `callers/react/index.ts` |
| `@foxworth/boundary/telemetry` | `core/telemetry` | `core/telemetry/index.ts` |
| `@foxworth/boundary/testing` | `core/testing` | `core/testing/index.ts` |
| `@foxworth/boundary/waist` | `adapters/waist` | `adapters/waist/index.ts` |
| `@foxworth/boundary/webmcp` | `callers/webmcp` | `callers/webmcp/index.ts` |
| `@foxworth/boundary/react/styles.css` | `callers/react` | `callers/react/styles.css` |
<!-- subpaths:end -->

## Working on the package

One package with explicit subpaths; the modules are not published separately.

```text
packages/
  core/        program, host, drafts, artifact, handoff, control, telemetry, testing, devtools
  discovery/   reach, bus
  callers/     client, inspector, react, webmcp
  adapters/    http, frameworks, cloudflare, electron
  harness/     core, node, mcp, electron, telemetry
```

Each module is one folder of source files; there is no per-module `src/`.
Host's request-contribution seam is package-private under `core/host`.
`/control/host` is Control's public contribution bridge in `core/control`.
Cross-module imports use the owning public subpath or an explicit package-private
`#` import for internal composition.

Subpaths whose built module graph imports a `node:` builtin publish only a
`node` condition, so a browser or worker bundle fails at resolution.

`package.json` is the only manifest: its `exports` point at source for the
workspace, and tsdown keeps `publishConfig.exports` pointing at `dist/`, which
`pnpm pack` applies. The build runs publint and arethetypeswrong and fails on
any finding. Applications and executable proofs remain under `examples/`
and `tests/`; Rust remains an independent native implementation under `crates/`.

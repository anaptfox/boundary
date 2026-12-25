# Harness

**Serve one [Boundary](https://github.com/anaptfox/boundary) Binding to embedded clients, command-line tools and MCP agents.**

A document editor can save a draft and request publication. A monitor only needs to see what’s under review and what went live. Give it a grant for one operation on the editor’s Binding. Harness limits both what the monitor can discover and what it can call.

## Watch a publication

[Folio](../../examples/harness/document-workspace/README.md) already has a [Binding](../../examples/harness/document-workspace/boundary.ts) that connects document operations to their handlers and access checks. This example embeds a Harness server in Folio. It accepts only grants and gives the monitor a read-only session for one document.

```typescript
import { createGrantRegistry, createHarnessServer, grantAccess } from "@foxworth/boundary/harness";
import { binding } from "../../examples/harness/document-workspace/boundary";

const grants = createGrantRegistry({ manifest: binding.manifest });
const { grant } = await grants.createGrant({
  label: "Publication monitor",
  interactions: ["documents.publicationStatus"],
  modes: ["direct"],
});
const server = createHarnessServer({
  app: "folio", version: "1.0.0", binding,
  access: grantAccess(grants),
  context: () => ({
    session: "alice", documentId: "doc-1", canEdit: false,
  } as const),
});
const client = server.createClient({ token: grant.token });
const catalog = await client.listAll();
const progress = await client.invoke("publicationStatus", { id: "doc-1" });
```

The catalog contains just `publicationStatus`. While revision 2 awaits review, the monitor sees the proposed text and `published: null`. Calling `get` to read the current draft returns `GRANT_SCOPE_DENIED`, even if the monitor knows the operation’s name.

When the editor saves revision 3, Folio rejects approval of revision 2. Once Alice approves a fresh proposal in the host application, the monitor sees revision 3 published. Revoking its grant blocks the next read.

### Run it

Use the Node and pnpm versions pinned by Boundary. From the workspace root, run

```sh
pnpm install --frozen-lockfile
pnpm exec vitest run --config config/vitest.harness.config.ts folio-publication
node --import tsx examples/harness/doors.ts
```

The test connects MCP clients over loopback HTTP, runs the embedded monitor and calls the host’s review function with a test identity. It removes its temporary drafts and SQLite journal on exit.

The [standalone example](../../examples/harness/doors.ts) takes one `status` operation through an embedded client, a TCP daemon, the CLI, a MessagePort with simulated Electron IPC and an MCP client. It prints the CLI reply and a success message, then exits.

## When to use Harness

Boundary can run your operations in process on its own. Add `@foxworth/boundary/harness` when callers need to discover operations, use revocable grants or reach the same application through another interface.

`createHarnessServer` gives you a Fetch handler, `server.fetch`. Start in process with `server.createClient()`. You can reuse the Binding and handlers as you add clients.

| Caller | How to connect |
| --- | --- |
| Embedded client | Use `listCore()`, `search()` and `describe()` to explore allowed operations, then `invoke()` to call one. |
| Local process | Start a TCP or Unix socket daemon with `startLocalDaemon`. Pass its `fetch` and `baseUrl` to `createHarnessClient`. |
| Command line | Pass arguments and a client to `runHarnessCli`. It returns an exit code and writes JSON by default. |
| MCP agent | Mount one `createHarnessMcpHandler`. Each request’s credentials decide which tools that caller sees and can call. For explicit tools on a host-selected Binding, use `createMcpHandler` as Folio does. |
| Desktop renderer | Bridge `server.fetch` with `installElectronMessagePortBridge`. Check the sender, frame and URL before accepting the port. |

## What the application controls

- **Identity.** Decide who each request comes from and which Binding they get with [`access`](../../docs/guides/harness.md#caller-access-and-grants). Derive the application session from that identity. The monitor example accepts one grant and uses one fixed test session. A multi-user host must map each caller to its own session.
- **Approval.** A grant can let an agent request publication. Folio checks the reviewer, proposal digest and saved revision, then records and verifies publication using Boundary Control. Approval stays outside the MCP tool list.
- **Recovery.** A successful request can return `delivery: "awaiting_confirmation"`. If a reply is lost and delivery is `unknown`, check the application’s records before trying again. A request ID alone cannot prevent duplicate writes.

## Install and verify

Install `@foxworth/boundary`; Harness is part of it. Add [optional peers](../../docs/guides/harness.md#package-entry-points) for MCP or Electron as needed.

From the workspace root, `just test-harness` runs the tests and the Node `workerd` export check. `just harness-packed` packs the SDK and runs the standalone example against an isolated offline install.

## Further reading

- [Serving guide](../../docs/guides/harness.md) covers caller access, scoped discovery, protocols, delivery and approvals.
- [Migrating to 0.5](../../docs/guides/harness.md#migrating-to-05) covers the move into `@foxworth/boundary`.
- [Migrating to 0.4](../../docs/guides/harness.md#migrating-to-04) covers the change to `access` and per-caller MCP tools.
- [Migrating to 0.3](../../docs/guides/harness.md#migrating-to-03) covers mode selection, discovery, review, output limits and ports.
- [Folio](../../examples/harness/document-workspace/README.md) walks through document publication. [Todo](../../examples/harness/todo-multisurface/README.md) shares one store across a screen, an agent and MCP.
- [Runtime checks](../../docs/guides/harness.md#runtime-checks) explain what the package, Electron, Pi and transport tests exercise.

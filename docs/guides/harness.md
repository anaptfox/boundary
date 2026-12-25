---
title: "Serving a Boundary Binding"
description: "Serve one Binding to embedded clients, local processes, MCP agents and Electron with Harness."
---

# Serving a Boundary Binding

Start with the [publication monitor](../../packages/harness/README.md#watch-a-publication) for an embedded client or [run one Binding through several interfaces](../../examples/harness/doors.ts). Both use the public package imports.

## Package entry points

Harness ships inside `@foxworth/boundary`. Import the entries you use; nothing else in Boundary loads them.

| Import | Use it for | Additional dependency |
| --- | --- | --- |
| `@foxworth/boundary/harness` | Server, client, grants, discovery, observations, revision store, portable MessagePort | None |
| `@foxworth/boundary/harness/node` | Local daemon, CLI, private connection files, file storage for large results, job ledger | Node.js 24.21+ |
| `@foxworth/boundary/harness/mcp` | Explicit tools on a Binding or tools discovered through a Harness server | `@modelcontextprotocol/server` `^2.6.0` |
| `@foxworth/boundary/harness/electron` | Electron main, preload and renderer bridges | Electron 33+ at runtime |
| `@foxworth/boundary/harness/telemetry` | Compare offered operations with observed calls using `createHarnessTelemetry` | None |

Only `/harness/node` imports Node built-ins. The [packaging tests](../../tests/typescript/harness/packaging.test.ts) check the built modules and declarations. The MCP examples also use `@modelcontextprotocol/client` from the checkout’s development dependencies.

## Caller access and grants

Every route except `GET /health` asks one question first: who is calling, and what can they use? Answer it with `access`, a function from the request to that caller’s access. There is no default. Pass a list to try several in order.

```typescript
const server = createHarnessServer({
  app: "ship", version: "1.0.0",
  access: [
    ownerAccess(createTokenOwnerAuth(ownerSecret, "captain")),
    grantAccess(grants),
    async ({ request }) => {
      const session = await sessions.find(bearerTokenFrom(request));
      return session && {
        kind: "scoped", principal: session.userId,
        binding: bindings[session.role], authority: session.id,
      };
    },
  ],
  binding: bindings.captain,
  context: ({ caller }) => ({ caller }),
});
```

| Ready-made resolver | Who it accepts |
| --- | --- |
| `ownerAccess(authenticate)` | An owner your function verifies. Return a stable, nonempty `principal`, or `null` to decline. `createTokenOwnerAuth(token, principal)` handles a shared secret. |
| `grantAccess(grants)` | Bearer tokens issued by a grant registry or store. |
| `trustedLocalAccess(principal)` | Everyone, as the owner, including requests carrying a grant. Use it only inside a process that already trusts every caller, and put nothing after it. |

Your own resolver returns one of three things.

- **Access** to accept. A `scoped` caller can use exactly the `binding` you return, minus anything `ownerOnly`. Only an `owner` can reach `ownerOnly` operations. `owner` and `grant` access use the server’s `binding` when they don’t name one. A `scoped` caller must name one.
- **`null`** to decline and let the next resolver try. If all decline, the caller gets 401.
- **A failure envelope** to refuse and stop.

If a resolver throws, or returns access it can’t use, the caller gets `ACCESS_UNAVAILABLE` and no other resolver runs. The thrown message stays private.

Discovery, invocation, digest checks and `/protocol` all use the resolved access, so callers with different Bindings can share a server. Another caller’s operation looks like one that doesn’t exist. Omit the server’s `binding` when every caller has their own. `server.discovery` and the health digest are then absent.

**Resolvers run twice.** Harness resolves access again after building the context, immediately before dispatch. The call stops if access is gone, or if its principal, `authority`, grant or Binding changed. Set `authority` to the session or run ID so that a replaced session stops too. Don’t consume a one-time credential in a resolver. Return the same Binding object for the same access, because Harness caches by object.

Give a caller their own names or core tools with `discovery` on the access. It layers over the server’s `discovery`. Operations the server reserves with `ownerOnly` stay reserved whatever they are called. If the server has no `binding`, list them by interaction ID.

Use `createGrantRegistry({ manifest: binding.manifest })` to issue grants. Share the bearer token only with its intended caller. The registry keeps a hash. A connection file can contain the actual token, so protect it as a secret. The Node helpers use mode `0600` on Unix.

Grant a specific list of interaction IDs and modes. Use `scope.locations` to limit where the grant works. The [standalone example](../../examples/harness/doors.ts) permits `/demo` and checks for `GRANT_LOCATION_DENIED` elsewhere. Resolve the location on the host and enforce access to the actual document or resource in the application. Recheck current policy at the point of a write.

Reserve sensitive operations with `ownerOnly` in both the registry and discovery options. Grant discovery intersects the Binding’s modes with the grant, excludes ungranted and owner-only operations, and omits operations with no remaining modes. The server checks authorization again on invocation.

## Fetch routes

A `ServerFetch` takes a `Request` and returns a promise for a `Response`. The same handler works in process or behind a transport. These paths are relative to the server’s optional `basePath`.

| Route | Behavior |
| --- | --- |
| `GET /health` | Public app, version, capabilities and, when the server has a shared Binding, its digest. Keep sensitive data out of health metadata. |
| `GET /discovery` | List core operations. Use `?all=true` for the full scoped list or `?q=…` to search. |
| `GET /discovery/:name` | Read the allowed modes, schemas and description for one operation. |
| `POST /invoke` | Send `operation`, `input`, optional `requestId` and `mode`. Receive a Harness response with `ok`, `delivery` and `requestId`. |
| `GET /protocol/manifest` and `POST /protocol/invoke` | Use the Boundary v1 protocol with `createRemoteSessionTransport`. The manifest can’t be filtered, so anyone but an owner needs a Binding with nothing they aren’t allowed to use. For a grant, supply one with `deriveBinding`. |
| `GET /events` | Stream observations as server-sent events (SSE). |
| `GET /surface/state` and `POST /surface/wait` | Read or wait for a revision when the host supplies a surface store. |

Except for `GET /health`, requests carrying an `Origin` header are rejected unless `allowedOrigins` permits that origin. Custom `routes` can receive an anonymous caller. Authorize access in each custom route. Any accepted caller can read events and surface state. Choose what to expose there separately from operations. The remote door accepts owners and grants only.

For local services, `startLocalDaemon` starts a loopback TCP or Unix socket listener or reports an existing leader. `discoverLocalDaemon` checks the XDG `service.json` record and health. `connectLocalDaemon` builds a client. Close a listener you started when the host shuts down. See the [live daemon tests](../../tests/typescript/harness/harness-daemon.live.test.ts).

## MCP tools

Both HTTP adapters use MCP `2026-07-28` and reject legacy connections. Choose how the host will determine the caller’s tools.

- **From a Harness server.** Over HTTP, use one `createHarnessMcpHandler` for all callers. It builds each request’s tools from what the server’s [`access`](#caller-access-and-grants) gives that caller, and a refused caller gets the server’s refusal. For a connection that belongs to one caller, such as stdio, use `createHarnessMcpServer` with that caller’s `token` or `headers`. See the [standalone example](../../examples/harness/doors.ts).
- **From a Binding.** Use `createMcpHandler` or `createMcpServer` with `tool` or `toolsFor`. The host authenticates the caller and chooses a Binding. [Folio](../../examples/harness/document-workspace/agent-entry.ts) selects read or draft access. [Todo](../../examples/harness/todo-multisurface/serve.ts) uses `serveHost` to mount MCP and two Boundary protocol routes together.

The HTTP handler passes on `authorization`, `origin` and the server’s location header. List any others your resolver reads in `forwardHeaders`, such as `cookie`. Set `location` to serve one location whatever the caller sends. The Harness server sees a request for its own route, not the original URL, so verify URL-bound proofs such as DPoP before the handler. With `trustedLocalAccess`, everyone who can reach the handler is the owner.

The result shapes differ. A tool backed by Harness exposes the Harness response in `structuredContent`. An explicit Binding tool returns a Boundary outcome there. For a publication request, look for `delivery: "awaiting_confirmation"` in the first case and `result.kind: "proposed"` in the second.

## Invocation delivery

Pass `expectedBindingDigest` to the client to pin a reviewed Binding. Before the first pinned invocation the client checks its own digest at `/discovery`. It sends `x-harness-expected-binding-digest` on every pinned invocation so the server can reject a change with `BINDING_DIGEST_MISMATCH` before dispatch.

`client.invoke()` resolves to the server’s response, including policy denials. If the transport cannot send the call or confirm its reply, it rejects with `HarnessInvocationError`. The error’s `envelope` retains the request ID and reports `not_started` when dispatch can be ruled out or `unknown` when the host might have received the call. The CLI and Harness MCP adapter preserve these outcomes.

| `delivery` | What the caller knows |
| --- | --- |
| `not_started` | Execution did not start. Check the error and its retry guidance. |
| `not_completed` | The operation did not complete successfully. Inspect the reported failure. |
| `committed` | The operation completed. Check `ok` before using its value. A completed status read only confirms the read. |
| `awaiting_confirmation` | A proposal or preview awaits a separate decision. |
| `unknown` | The effect may already have happened. Look up a receipt or reconcile with application state before issuing another command. |

A request ID correlates one exchange. Use an application command key for deduplication. The [lost reply test](../../tests/typescript/harness/harness-save.test.ts) shows one completed write and a CLI response of `unknown`.

## Approval and recovery

If your application already has an approval queue, give Boundary's `createHost` a [request function](../reference/host.md#operations-that-need-approval) and list the operation under that caller's `request`. Harness answers with 202 and `awaiting_confirmation`, and `value` holds the ID your function returned. The [host request test](../../tests/typescript/harness/harness-host-requests.test.ts) shows one caller asking and another running the same operation.

Use `createTwoPhaseAcceptance` for a [process-local preview and confirmation](../../tests/typescript/harness/harness-acceptance.test.ts). Require a trusted local owner in `isOwner` at both steps. Keep confirmation out of the agent tool list. The input must support structured cloning. Any authorized owner with the token may confirm. The token expires, disappears on restart and is consumed before dispatch. Inspect application state if the result is uncertain.

For review across processes or restarts, use Boundary Control with a persistent journal. Keep the authority to approve separate from the grant to request review. The [publication example](../../examples/harness/document-workspace/publication.ts) checks the exact reviewed draft and verifies the stored result.

With `createRemoteDoor`, a recorded decision proves delivery to the application’s journal. Only the application’s execution and verification records establish whether the effect happened. [Recovery after restart](../../tests/typescript/harness/harness-remote-door.test.ts) reads the stored decision and current Control status without repeating the decision or applying the effect.

## Migrating to 0.5

Harness and Telemetry moved into `@foxworth/boundary`. Remove `@foxworth/harness` and `@foxworth/boundary-telemetry` from your dependencies and change the imports. The exported names are the same.

| Before 0.5 | 0.5 |
| --- | --- |
| `@foxworth/harness` | `@foxworth/boundary/harness` |
| `@foxworth/harness/node`, `/mcp`, `/electron`, `/telemetry` | `@foxworth/boundary/harness/node`, `/mcp`, `/electron`, `/telemetry` |
| `@foxworth/boundary-telemetry` | `@foxworth/boundary/telemetry` |

`@modelcontextprotocol/server` is now an optional peer of `@foxworth/boundary`.

## Migrating to 0.4

`access` replaces the `owner` and `grants` options of `createHarnessServer`. A server without it throws at construction.

| 0.3 | 0.4 |
| --- | --- |
| `owner: { mode: "authenticated", authenticate }` | `access: ownerAccess(authenticate)` |
| `owner: { mode: "trusted-local", principal }` | `access: trustedLocalAccess(principal)` |
| `owner: { mode: "authenticated", authenticate }, grants` | `access: [ownerAccess(authenticate), grantAccess(grants)]` |
| `owner: { mode: "authenticated", authenticate: () => null }, grants` | `access: grantAccess(grants)` |

- **Owners are checked twice.** In 0.3 only grants were checked again before dispatch. An owner authenticator must now give the same answer both times.
- **Handle `scoped` callers.** `info.caller.kind` can be `"scoped"` in `context` and `routes` if you return that access.
- **Pinned clients read `/discovery`, not `/health`.** The caller needs valid credentials before the first pinned call. `health().bindingDigest` is optional.
- **`HarnessOwnerAccess` is gone.** Use `HarnessAccessResolver`.
- **One MCP handler serves every caller.** `createHarnessMcpHandler` no longer takes `token`, `headers` or `discovery`. MCP clients send their own credentials, so remove any per-caller handlers. If you relied on the handler’s fixed token, the endpoint now requires one from the client.
- **`resolveCallOptions` is gone.** Use `forwardHeaders`, or `location` for a fixed location.
- **MCP tools always come from `/discovery`.** `createHarnessMcpServer({ server })` now needs credentials the server accepts. Owner-only operations return `OPERATION_NOT_FOUND` from `harness_invoke`.

## Migrating to 0.3

1. **Choose the mode.** If a caller can both execute and request review, specify `mode: "direct"` or `mode: "request"` in `POST /invoke`, `client.invoke` and progressive MCP. The CLI equivalent is `records.save --title Draft --mode request`. Omission returns `MODE_REQUIRED` before dispatch when both modes are available. Unknown modes are rejected. CLI exit 0 includes review submission, so check `delivery` in the JSON output. Text output and Harness MCP tools include delivery and request ID.
2. **Check discovery.** Configure `discovery.core` with a nonempty list for a small initial catalog. Omitting it or passing an empty list selects every eligible operation. Conflicting IDs, names and aliases are rejected. Use matching 0.3 servers so detail responses carry the list’s Binding digest.
3. **Choose MCP tools.** The Harness adapter exposes core operations directly by default. A mixed operation produces `<name>_direct` and `<name>_request`. Set `progressive: true` to add `harness_search`, `harness_describe` and `harness_invoke`. Remote setup fetches only core details. The HTTP handler constructs a server per exchange, so failed discovery can reject the exchange before tool registration. Progressive calls load other operations on demand with the caller’s credentials. A standalone `fetchRemoteDiscoveryCatalog` loads the full scoped catalog by default.
4. **Grant review explicitly.** Use request-only grants for reviewed operations. The deprecated `confirmFirst` setting rejects grants that include direct mode for a listed operation, even if the operation only supports direct calls. Add request support before delegating it. The setting supplies no approval evidence. When available, `request.previewSchema` describes the preview field and `request.controlDigest` identifies the Control definition.
5. **Configure remote review.** Omit both Control hooks for monitoring and capture. For review, supply both `recordControlDecision` (return a non-null journal record) and read-only `readControlStatus`. For restart recovery, pass an explicit scope to `getProposal` and implement `recoverDecision(id, scope, info)` returning the stored `{ proposal, decisionReceipt }`. Capture deduplication lasts for the lifetime of the door. The host owns durable storage.
6. **Bound output.** `maxInlineBytes` limits preview text. `maxResultBytes` (minimum 1,024) caps the serialized MCP tool result including structured data and media, excluding transport framing. Oversized replies set `truncated: true` and omit the original value. A `spillSink` can store the full response and return an artifact reference. Only expose paths appropriate for that caller. With the cap enabled, keep supplied request IDs within 192 JSON-encoded bytes.
7. **Use finite MessagePort calls.** The bridge supports abort and returns HTTP 501 for SSE. Use `surfaceWait` or remote event pages for updates. In Electron, use `allowElectronSender` from `@foxworth/boundary/electron` to [check the actual sender, frame and URL](../../tests/typescript/harness/harness-electron-port.test.ts) before accepting a transferred port.

## Runtime checks

Run these from the workspace root.

- `just test-harness` covers the examples served over loopback HTTP, local daemons, grants, owner checks, MCP auth refresh, experimental tasks and events, frozen schemas and packaging. `just harness-packed` installs the packed SDK offline outside the workspace, checks optional peer isolation, type-checks and runs the standalone example, then repeats the schema check. Both schema checks use Node’s `--conditions=workerd`. Neither runs a Worker isolate.
- `just harness-electron` uses a windowless Electron main process with real `MessageChannelMain` ports and an injected IPC receiver. It checks the round trip and cleanup. A live renderer requires separate testing.
- `node --import tsx examples/harness/pi/smoke.mjs` runs a local session with the optional `@earendil-works/pi-coding-agent` 0.83.0 when installed. You can pass the SDK’s ESM entry file as the first argument. The [Pi example](../../examples/harness/pi/tools.ts) pairs a scoped catalog with a pinned client, separates call IDs, forwards cancellation and changes active tools between turns. Recreate it when the principal changes.
- The default transport tests use local fixtures. To qualify the pinned Tailscale carrier without enrollment, point `HARNESS_TAILSCALE_VENDOR_DIR` at the directory containing its archive and `tailscale.PIN.json`, set `HARNESS_TAILSCALE_HELPER_PATH` to the helper fixture script and run `pnpm exec vitest run --config config/vitest.harness.config.ts harness-remote-door.test`.

# Serving a Boundary Binding

Start with the [publication monitor](../README.md#watch-a-publication) for an embedded client or [run one Binding through several interfaces](../examples/doors.ts). Both use the public package imports.

## Package entry points

Harness requires `@foxworth/boundary` `^0.3.0` as a peer. Keep one copy of Boundary in the host and import the adapters you use.

| Import | Use it for | Additional dependency |
| --- | --- | --- |
| `@foxworth/harness` | Server, client, grants, discovery, observations, revision store, portable MessagePort | None |
| `@foxworth/harness/node` | Local daemon, CLI, private connection files, file storage for large results, job ledger | Node.js 24.21+ |
| `@foxworth/harness/mcp` | Explicit tools on a Binding or tools discovered through a Harness server | `@modelcontextprotocol/server` `^2.6.0` |
| `@foxworth/harness/electron` | Electron main, preload and renderer bridges | Electron 33+ at runtime |
| `@foxworth/harness/telemetry` | Compare offered operations with observed calls using `createHarnessTelemetry` | `@foxworth/boundary-telemetry` `^0.3.0` |

Only `/node` imports Node built-ins. The [packaging tests](../tests/packaging.test.ts) check the built modules and declarations. The MCP examples also use `@modelcontextprotocol/client` from the checkout’s development dependencies.

## Owner identity and grants

`createHarnessServer` checks owner identity before a bearer grant. Choose one owner policy.

- With `mode: "authenticated"`, return a stable, nonempty `principal` for a verified owner. Return `null` to decline owner access and allow grant authentication. For a shared owner secret, `createTokenOwnerAuth(token, principal)` supplies the authenticator.
- With `mode: "trusted-local"`, every request receives the configured owner identity, including requests carrying a grant. Use this only inside an embedding process that already trusts every caller.

Use `createGrantRegistry({ manifest: binding.manifest })` to issue grants. Share the bearer token only with its intended caller. The registry keeps a hash. A connection file can contain the actual token, so protect it as a secret. The Node helpers use mode `0600` on Unix.

Grant a specific list of interaction IDs and modes. Use `scope.locations` to limit where the grant works. The [standalone example](../examples/doors.ts) permits `/demo` and checks for `GRANT_LOCATION_DENIED` elsewhere. Resolve the location on the host and enforce access to the actual document or resource in the application. Recheck current policy at the point of a write.

Reserve sensitive operations with `ownerOnly` in both the registry and discovery options. Grant discovery intersects the Binding’s modes with the grant, excludes ungranted and owner-only operations, and omits operations with no remaining modes. The server checks authorization again on invocation.

## Fetch routes

A `ServerFetch` takes a `Request` and returns a promise for a `Response`. The same handler works in process or behind a transport. These paths are relative to the server’s optional `basePath`.

| Route | Behavior |
| --- | --- |
| `GET /health` | Public app, version, capabilities and Binding digest. Keep sensitive data out of health metadata. |
| `GET /discovery` | List core operations. Use `?all=true` for the full scoped list or `?q=…` to search. |
| `GET /discovery/:name` | Read the allowed modes, schemas and description for one operation. |
| `POST /invoke` | Send `operation`, `input`, optional `requestId` and `mode`. Receive a Harness response with `ok`, `delivery` and `requestId`. |
| `GET /protocol/manifest` and `POST /protocol/invoke` | Use the Boundary v1 protocol with `createRemoteSessionTransport`. A grant requires a narrowed Binding from `deriveBinding` or the server refuses access. |
| `GET /events` | Stream observations as server-sent events (SSE). |
| `GET /surface/state` and `POST /surface/wait` | Read or wait for a revision when the host supplies a surface store. |

Except for `GET /health`, requests carrying an `Origin` header are rejected unless `allowedOrigins` permits that origin. Custom `routes` can receive an anonymous caller. Authorize access in each custom route. Choose which data to expose in events and surface state separately from operation grants.

For local services, `startLocalDaemon` starts a loopback TCP or Unix socket listener or reports an existing leader. `discoverLocalDaemon` checks the XDG `service.json` record and health. `connectLocalDaemon` builds a client. Close a listener you started when the host shuts down. See the [live daemon tests](../tests/harness-daemon.live.test.ts).

## MCP tools

Both HTTP adapters use MCP `2026-07-28` and reject legacy connections. Choose how the host will determine the caller’s tools.

- **From a Harness server.** Use `createHarnessMcpHandler` or `createHarnessMcpServer` with the caller’s credentials. The [standalone example](../examples/doors.ts) uses a dedicated handler for one grant. Keep discovery and invocation under the same authority. A prebuilt catalog must already be scoped for that caller.
- **From a Binding.** Use `createMcpHandler` or `createMcpServer` with `tool` or `toolsFor`. The host authenticates the caller and chooses a Binding. [Folio](../examples/document-workspace/agent-entry.ts) selects read or draft access. [Todo](../examples/todo-multisurface/serve.ts) uses `serveHost` to mount MCP and two Boundary protocol routes together.

The result shapes differ. A tool backed by Harness exposes the Harness response in `structuredContent`. An explicit Binding tool returns a Boundary outcome there. For a publication request, look for `delivery: "awaiting_confirmation"` in the first case and `result.kind: "proposed"` in the second.

## Invocation delivery

Pass `expectedBindingDigest` to the client to pin a reviewed Binding. Before the first pinned invocation the client checks `/health`. It sends `x-harness-expected-binding-digest` on every pinned invocation so the server can reject a change with `BINDING_DIGEST_MISMATCH` before dispatch.

`client.invoke()` resolves to the server’s response, including policy denials. If the transport cannot send the call or confirm its reply, it rejects with `HarnessInvocationError`. The error’s `envelope` retains the request ID and reports `not_started` when dispatch can be ruled out or `unknown` when the host might have received the call. The CLI and Harness MCP adapter preserve these outcomes.

| `delivery` | What the caller knows |
| --- | --- |
| `not_started` | Execution did not start. Check the error and its retry guidance. |
| `not_completed` | The operation did not complete successfully. Inspect the reported failure. |
| `committed` | The operation completed. Check `ok` before using its value. A completed status read only confirms the read. |
| `awaiting_confirmation` | A proposal or preview awaits a separate decision. |
| `unknown` | The effect may already have happened. Look up a receipt or reconcile with application state before issuing another command. |

A request ID correlates one exchange. Use an application command key for deduplication. The [lost reply test](../tests/harness-save.test.ts) shows one completed write and a CLI response of `unknown`.

## Approval and recovery

Use `createTwoPhaseAcceptance` for a [process-local preview and confirmation](../tests/harness-acceptance.test.ts). Require a trusted local owner in `isOwner` at both steps. Keep confirmation out of the agent tool list. The input must support structured cloning. Any authorized owner with the token may confirm. The token expires, disappears on restart and is consumed before dispatch. Inspect application state if the result is uncertain.

For review across processes or restarts, use Boundary Control with a persistent journal. Keep the authority to approve separate from the grant to request review. The [publication example](../examples/document-workspace/publication.ts) checks the exact reviewed draft and verifies the stored result.

With `createRemoteDoor`, a recorded decision proves delivery to the application’s journal. Only the application’s execution and verification records establish whether the effect happened. [Recovery after restart](../tests/harness-remote-door.test.ts) reads the stored decision and current Control status without repeating the decision or applying the effect.

## Migrating to 0.3

1. **Choose the mode.** If a caller can both execute and request review, specify `mode: "direct"` or `mode: "request"` in `POST /invoke`, `client.invoke` and progressive MCP. The CLI equivalent is `records.save --title Draft --mode request`. Omission returns `MODE_REQUIRED` before dispatch when both modes are available. Unknown modes are rejected. CLI exit 0 includes review submission, so check `delivery` in the JSON output. Text output and Harness MCP tools include delivery and request ID.
2. **Check discovery.** Configure `discovery.core` with a nonempty list for a small initial catalog. Omitting it or passing an empty list selects every eligible operation. Conflicting IDs, names and aliases are rejected. Use matching 0.3 servers so detail responses carry the list’s Binding digest.
3. **Choose MCP tools.** The Harness adapter exposes core operations directly by default. A mixed operation produces `<name>_direct` and `<name>_request`. Set `progressive: true` to add `harness_search`, `harness_describe` and `harness_invoke`. Remote setup fetches only core details. The HTTP handler constructs a server per exchange, so failed discovery can reject the exchange before tool registration. Progressive calls load other operations on demand with the caller’s credentials. A standalone `fetchRemoteDiscoveryCatalog` loads the full scoped catalog by default.
4. **Grant review explicitly.** Use request-only grants for reviewed operations. The deprecated `confirmFirst` setting rejects grants that include direct mode for a listed operation, even if the operation only supports direct calls. Add request support before delegating it. The setting supplies no approval evidence. When available, `request.previewSchema` describes the preview field and `request.controlDigest` identifies the Control definition.
5. **Configure remote review.** Omit both Control hooks for monitoring and capture. For review, supply both `recordControlDecision` (return a non-null journal record) and read-only `readControlStatus`. For restart recovery, pass an explicit scope to `getProposal` and implement `recoverDecision(id, scope, info)` returning the stored `{ proposal, decisionReceipt }`. Capture deduplication lasts for the lifetime of the door. The host owns durable storage.
6. **Bound output.** `maxInlineBytes` limits preview text. `maxResultBytes` (minimum 1,024) caps the serialized MCP tool result including structured data and media, excluding transport framing. Oversized replies set `truncated: true` and omit the original value. A `spillSink` can store the full response and return an artifact reference. Only expose paths appropriate for that caller. With the cap enabled, keep supplied request IDs within 192 JSON-encoded bytes.
7. **Use finite MessagePort calls.** The bridge supports abort and returns HTTP 501 for SSE. Use `surfaceWait` or remote event pages for updates. In Electron, use `allowElectronSender` from `@foxworth/boundary/electron` to [check the actual sender, frame and URL](../tests/harness-electron-port.test.ts) before accepting a transferred port.

## Runtime checks

Run these from the [Harness directory](../README.md#run-it) after building the workspace peers with `just harness-deps`.

- `pnpm check` covers the examples served over loopback HTTP, local daemons, grants, owner checks, MCP auth refresh, experimental tasks and events, frozen schemas and packaging. `pnpm test:packed` installs the packed libraries offline outside the workspace, checks optional peer isolation, type-checks and runs the standalone example, then repeats the schema check. Both schema checks use Node’s `--conditions=workerd`. Neither runs a Worker isolate.
- `pnpm test:electron-port` uses a windowless Electron main process with real `MessageChannelMain` ports and an injected IPC receiver. It checks the round trip and cleanup. A live renderer requires separate testing.
- After `pnpm build`, `node --import tsx examples/pi/smoke.mjs` runs a local session with the optional `@earendil-works/pi-coding-agent` 0.83.0 when installed. You can pass the SDK’s ESM entry file as the first argument. The [Pi example](../examples/pi/tools.ts) pairs a scoped catalog with a pinned client, separates call IDs, forwards cancellation and changes active tools between turns. Recreate it when the principal changes.
- The default transport tests use local fixtures. To qualify the pinned Tailscale carrier without enrollment, point `HARNESS_TAILSCALE_VENDOR_DIR` at the directory containing its archive and `tailscale.PIN.json`, set `HARNESS_TAILSCALE_HELPER_PATH` to the helper fixture script and run `pnpm exec vitest run tests/harness-remote-door.test.ts`.

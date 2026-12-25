# Publish a document with Folio

An editor requests publication over MCP. A monitor in the same process can follow the review. Only Alice can approve the exact saved draft through the host application.

## Run the example

Use the Node and pnpm versions pinned by Boundary. From the workspace root, run

```sh
pnpm install --frozen-lockfile
pnpm exec vitest run --config config/vitest.harness.config.ts folio-publication
```

The [test](../../../tests/typescript/harness/folio-publication.test.ts) connects MCP SDK clients over loopback HTTP, creates a temporary JSON draft store and SQLite journal, and calls the review function directly with a test session. It runs from source because Folio hashes its TypeScript files to identify the publication implementation.

## Who can do what?

| Caller | How the host grants access | Available operations |
| --- | --- | --- |
| MCP reader | `folio:read` selects the read Binding | `getDocument`, `publicationStatus` |
| MCP editor | `folio:read` and `folio:draft` select the editor Binding | Reader tools plus `saveDraft` and `requestPublish` |
| Embedded monitor | A Harness grant on the editor Binding | Only `publicationStatus`, including proposed and published text |
| Alice in the host | A trusted, non-delegated editor session | Review the proposal and reconcile an existing attempt |

The [MCP entry](./agent-entry.ts) verifies the bearer token and resource before selecting a Binding. It uses `createMcpHandler` to expose specific tools. The [application](./boundary.ts) also checks the workspace and document. A client delegated to a different workspace cannot read the document even with both scopes.

The [embedded monitor](../../../packages/harness/README.md#watch-a-publication) uses `createHarnessServer`. Its grant limits both discovery and invocation. It cannot fetch the current draft with `get`. Revoking the grant stops the next status read.

## What happens to the draft?

1. The editor saves revision 2 and calls `requestPublish`. The result is a proposal. The monitor sees `needs-review` and no published document.
2. The host passes the proposal ID, digest and reviewer session to `publications.review`. Folio rejects a wrong digest or delegated reviewer. Once the editor saves revision 3, the earlier proposal fails the saved-draft check.
3. The editor requests review of revision 3. Alice approves it. [Folio’s Control policy and publication code](./publication.ts) check the saved draft and record the reviewed snapshot in SQLite. Repeating review reconciles the existing attempt. The reader and monitor both see revision 3.

## Embed the example

Mount the Fetch handler returned by `createFolioMcpEntry(verifier, resource)` at the configured resource URL. The [fixed credentials](./local-auth.ts) and the monitor’s fixed session are local test fixtures. For a multi-user host, derive the user, workspace and document from your own verified identity mapping. Keep approval outside the tool list.

Set `BOUNDARY_FOLIO_DATA_DIR` before importing Folio to choose storage (default `./data`). Set `BOUNDARY_FOLIO_PUBLICATIONS` to override the SQLite file. Use one host per process. Draft writes are serialized in process only. On shutdown, call `await entry.close()` before `publications.close()`.

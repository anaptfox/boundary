# Process tests

These are tests that spawn a real build or runtime. They are not fixtures
and they are not Vitest files.

`pnpm test` stays in-process. A missing Next, Bun, workerd, or Electron
must stay blocked, never a skipped-green unit test. `justfile` recipes run
these at the ladder tier that owns that evidence.

Fixtures consumed here live under `tests/fixtures/`.

`just release-test` runs the release subprocess, crash, and journal tests plus
the installed npm against a synthetic localhost registry. It is part of L3
`just gate`. These tests never use production credentials or publish to npmjs.org;
an unavailable npm executable or blocked loopback socket fails the recipe.


`just websocket-room-smoke` builds the separate Node WebSocket example and runs
`tests/typescript/live/websocket-room.test.ts` against a real socket. The
native SDK streams and reconnects; the host deduplicates proposals and approvals.
This proof uses a deterministic provider fixture and does not establish live
Ollama behavior. It is part of L5 `just e2e`.

`just rust-mcp-modern-smoke` builds the native Rust wire fixture and connects the
current SDK through `@modelcontextprotocol/client/stdio`. It establishes modern
discovery, catalog parsing and preservation of an unknown synthetic outcome.
It does not establish a real application Binding or complete SDK parity.

`just adapter-independence` copies the staged package into an isolated
consumer without installed peers. It verifies retained imports and rejects
the retired MCP, Automerge, Yjs and plugin subpaths and runtime dependencies.

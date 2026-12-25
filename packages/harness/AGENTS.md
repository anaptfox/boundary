# Agent notes — Harness

`@foxworth/boundary/harness` is a **library-first** multi-door agent and application harness built on `@foxworth/boundary`.

## Invariants

1. **One-way over Boundary.** Harness is `packages/harness`, published as `@foxworth/boundary/harness/*`. Import the rest of Boundary through its public subpaths, never by relative path. Nothing outside `packages/harness` may import it; `tests/typescript/package-boundaries.test.ts` enforces both. `electron` and `@modelcontextprotocol/server` stay optional peers.
2. **Strict portability boundaries.**
   - `@foxworth/boundary/harness` (root), `@foxworth/boundary/harness/mcp`, and `@foxworth/boundary/harness/electron` MUST contain zero `node:*` imports so they run cleanly across Node, Electron main/preload/renderer, browsers, and Cloudflare Workers.
   - Node-only runtime helpers (XDG paths, TCP/Unix daemon, mode-`0600` connection files, file spill sink, job ledger, CLI runner) live exclusively under `@foxworth/boundary/harness/node`.
   - Enforce these boundaries in `tests/typescript/harness/packaging.test.ts`.
3. **Domain-free.** Never embed product-specific concepts. Keep every primitive generic over a Boundary `ProjectionBinding`.
4. **Fail-closed security defaults.**
   - Harness servers require explicit `access`. There is no default owner, principals must be non-empty, and a resolver that throws refuses the request.
   - Every route reads the caller's Binding and operations from `packages/harness/core/server-access.ts`. Never read `options.binding` for a caller.
   - Access is resolved again immediately before dispatch on `/invoke` and `/protocol`. Keep both.
   - Grant callers see only granted interactions & intersected modes on `/discovery` and `/discovery/:name`, never `ownerOnly` ops.
   - Bearer tokens are hashed at rest (`hashGrantToken`) and redacted from remote discovery errors (`fetchRemoteDiscoveryCatalog`).
   - Browser `Origin` headers are rejected unless explicitly allowed.
   - `createHarnessMcpHandler` holds no credentials. It forwards each request's own, and only the listed headers.
   - MCP exposes known operations directly by default. Progressive search/describe/invoke tools require `progressive: true`.
5. **Verify before claiming done.** Run `just test-harness` after an edit batch, then `just harness-packed` from the workspace root.

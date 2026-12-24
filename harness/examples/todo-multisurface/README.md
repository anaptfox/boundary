# Todo serving

Call `createTodoServing()` and pass Fetch requests to `serving.handler`. Call
`await serving.dispose()` at shutdown. This in-memory example assigns fixed
identities by route. Keep it inside a trusted local host. Authenticate callers
and authorize route access before exposing it to a network.

The screen client creates a todo through `/_boundary/screen`. The MCP client
at `/mcp` sees only the agent projection (`todos.list`, `todos.complete`,
`todos.reopen`). It completes the same todo. The agent protocol client at
`/_boundary/agent` reopens it. Both changes appear on the screen.

Run `pnpm build && pnpm exec vitest run tests/todo-serving.test.ts` from
`harness/` after running `just harness-deps` at the workspace root. The test sends SDK and Boundary protocol requests
over loopback HTTP to the same Fetch handler.

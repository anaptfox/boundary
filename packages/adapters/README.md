# `@foxworth/boundary/http`

Transport-neutral projection clients plus HTTP, OpenAPI, protocol, and
resolution helpers. `@foxworth/boundary/client` also supplies the
framework-neutral `watchInteraction` read store and explicit footprint
invalidation. Framework HTTP mounts live at
`@foxworth/boundary/frameworks/hono`, `@foxworth/boundary/frameworks/next`, and
`@foxworth/boundary/frameworks/vite`. The optional tRPC adapter is available only
from `@foxworth/boundary/frameworks/trpc`.

The package root does not load tRPC, Hono, or Vite. Those subpaths require
their optional peer dependencies.

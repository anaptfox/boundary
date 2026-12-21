# `@foxworth/boundary`

Native host integration for compiling, installing, projecting, admitting, and
binding interaction-first applications. The application host retains policy,
state, credentials, lifecycle, and execution authority.

The root works without optional peers. Use the built-in `b` schemas or
`portableSchema` for that path. To use Zod, install the optional `zod` peer
and register `zodSchemaAdapter` from `@foxworth/boundary/program/zod`.

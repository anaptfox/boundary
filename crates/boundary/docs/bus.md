# `boundary::bus`

A per-user local bus that resolves where a Binding can be reached.

- **Feature:** `bus`
- **TypeScript counterpart:** `@foxworth/boundary/bus`

The bus is a resolver, not a broker. It holds Reach records and nothing else: no authority, no invocation context, and no record of calls. A caller reaches the Binding directly. Trust is the OS user, and there is no network listener. Registration proves possession by fetching the manifest (`prove_possession_by_manifest`, Unix only).

Public API: `BusServer`, `BusClient`, `Registry`, `Request`, and `Response`.

- Examples: `examples/register.rs` and `examples/announce.rs` show registration and announcement.
- Tests: `tests/bus_socket_lifecycle.rs`. Run `cargo test -p boundary --features bus`.
- Used by: [the command line](./cli.md), which provides the `boundary bus` command.

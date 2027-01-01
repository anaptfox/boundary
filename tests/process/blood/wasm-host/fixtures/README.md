# Native Blood Wasm host fixtures

Hand-written WebAssembly Component Model fixtures for the native Blood Wasm
component execution proofs (`tests/process/blood/wasm-host/`). Each binary was
assembled from the checked-in `*.wat` source alongside it with the pinned
`wasm-tools` (`1.263.0` in `config/wasm-versions.json`) and validated with
component-model async disabled (`--features=-cm-async`).

- `bounded-ops.wat` -> `bounded-ops.component.wasm`: import-free component
  exporting `run(input: string) -> result<string, string>`. Dispatches on the
  first byte of `input`: `'c'` increments an instance-local counter (proving
  per-call isolation, persistent state, and post-trap store rebuild), `'l'`
  spins forever (proving call fuel exhaustion), `'m'` calls `memory.grow(64)`
  (4 MiB) and traps on `-1` (proving memory ceiling enforcement vs. positive
  control), `'e'` returns `err("domain-error")` (proving guest declared error),
  and `'t'` traps explicitly (`unreachable`).
- `startup-loop.wat` -> `startup-loop.component.wasm`: import-free component
  whose core `start` function spins forever, proving startup fuel exhaustion
  fails with `Certainty.Unknown` without hanging.
- `catch-err.wat` -> `catch-err.component.wasm`: imports
  `boundary:guest/footprints@1.0.0#images : func(request: string) -> result<string, string>`,
  deliberately catches `err` and flattens it into `ok("caught-err")`, proving
  `GuestReply.DeclaredError` is catchable while `GuestReply.Unknown` traps the
  guest before it can inspect or flatten the reply.

## Rebuild and verify

```sh
for name in bounded-ops startup-loop catch-err; do
  wasm-tools parse "tests/process/blood/wasm-host/fixtures/${name}.wat" \
    -o "tests/process/blood/wasm-host/fixtures/${name}.component.wasm"
  wasm-tools validate --features=-cm-async \
    "tests/process/blood/wasm-host/fixtures/${name}.component.wasm"
done
```

To verify checked-in binaries match their `*.wat` sources without rewriting:

```sh
for name in bounded-ops startup-loop catch-err; do
  wasm-tools parse "tests/process/blood/wasm-host/fixtures/${name}.wat" \
    | cmp -s - "tests/process/blood/wasm-host/fixtures/${name}.component.wasm"
  wasm-tools validate --features=-cm-async \
    "tests/process/blood/wasm-host/fixtures/${name}.component.wasm"
done
```

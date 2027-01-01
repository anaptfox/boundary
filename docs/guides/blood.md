---
title: "Boundary in Blood"
description: "Run a native Blood host, add Boundary to a Blood workspace and connect to TypeScript or Rust over Handoff."
---

# Boundary in Blood

Let an agent propose a deploy and let the owner make it live. The
[Blood package](../../blood/) checks the caller on each attempt. The
[host](../../examples/snippets/blood/deploy.blood) owns production state.

Blood is a first-class language in this repository. Support is experimental
because the [Blood 0.0.19 toolchain is still pre-alpha](https://github.com/anomalyco/blood/blob/v0.0.19/README.md).
Compiler updates may require source changes.

## Run a native host

Install [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19)
and keep the executable beside its `std-store` directory. With `blood` on
your path, run these commands from the repository root. This example needs
only Blood.

```console
blood run deploy.main
blood test
```

With `just`, you can also run `just example-blood` and `just blood-check`.
Those commands check the compiler version and accept `BLOOD_BIN` if the
executable lives elsewhere.

```text
Agent requests v2
Agent promotion denied, production stays on v1
Owner promotes v2
```

The example declares the same `app.promote` contract as the
[TypeScript app](../../README.md#what-gets-checked). The policy allows an
owner to promote and an agent to request a preview. The host deliberately
tries the agent on the broader binding to check admission.

<!-- snippet:examples/snippets/blood/deploy.blood#binding -->
```blood
let action = boundary.bind_contract<Actor, NoInput>(promote_contract()?, .Both, authorize)?
defer action.close()
let agent = action.restrict(.Request, agent_only)?
defer agent.close()

let proposal = agent.request(.Agent, NoInput {}, preview)
let refused = action.call(.Agent, NoInput {}, promote)
let before = Releases.live()
let accepted = action.call(.Owner, NoInput {}, promote)
```

`restrict` can narrow the allowed modes and add another policy. The parent
policy runs first. Calling `action.revoke()` blocks subsequent calls through
both bindings. Revoking a child leaves its parent usable. Each binding owns
a reference to the revocation state, so close each one with `defer`.

The host chooses the authenticated actor and the callbacks. Keep those
choices out of caller input. Here `preview` can return the proposed version
without access to the release service. Only `promote` needs that service.
The test counts writes and checks that exactly one ran.

## Use Boundary in your own workspace

Run `just pack-blood` from a pinned checkout. Extract
`dist/boundary-blood.tar.gz` alongside your `app/` directory and rename
the extracted `blood/` directory to `boundary/` for this core-only example.
If using the typed extension, keep both directory names as shipped. The archive includes
the production [Blood sources](../../blood/), [LICENSE](../../LICENSE) and
[NOTICE](../../NOTICE).
List both packages in your root `workspace.blood`.

```blood
Workspace { members: ["boundary", "app"] }
```

In `app/package.blood`, add the local dependency to your package. Paths
are relative to the consuming package.

```blood
Package {
    name: "app",
    entry: "app.main",
    caps: [.Stdio],
    deps: [Dep { name: "boundary", source: .Path { path: "../boundary" } }],
}
```

Copy [deploy.blood](../../examples/snippets/blood/deploy.blood) into `app/`,
change `namespace deploy` to `namespace app` and run `blood run app.main` from
the workspace root. The library declares no host capabilities. The example
uses standard output to show what happened.

## Typed authoring on Blood 0.0.28

The optional [typed package](../../blood-typed/package.blood) adds
`@derive(std.JsonSchema)`, closed wire codecs, tagged errors, typed projection
handles and synchronous dispatch. The core still runs on Blood 0.0.19.
Both packages declare zero capabilities and share the same canonical JSON,
schema validation, footprint matching and digest code.

To use both packages, extract the archive unchanged. Add `blood`, `blood-typed`
and your app to the workspace. Declare path dependencies named `boundary`
and `boundary-typed` pointing at `../blood` and `../blood-typed`.
The [consumer](../../tests/process/blood/sdk-parity/main.blood) compiles
developer and agent projections and the [native test](../../blood-typed/lifecycle_tests.blood)
exercises admission and revocation for a 13-operation developer surface and a
7-operation agent surface.

Use `boundary_typed.compile_typed_interaction` for a unary call.
For Handoff use `compile_handoff_zero` for an omitted argument. Pass
`interaction.definition()?` into `boundary.compile_interactions` to bind
either declaration to the core host. Handoff encodes omitted arguments as
`null`. The local `compile_zero_input_interaction` uses Living Sand's empty
object codec. Its conversion to a Handoff definition fails explicitly.

Run `just test-blood-typed` with `BLOOD_TYPED_BIN` pointing to Blood 0.0.28
or install the compiler under `~/.blood/toolchains/v0.0.28/`. The test
builds a fresh consumer from the archive and checks its manifests in
TypeScript and Rust. To run the same consumer with TypeScript alone, use
`node --import tsx tests/process/blood/sdk-parity/run.ts`.
Optionally set `LIVING_SAND_HOST_CLIENT` to an absolute path
to a local Living Sand host client module to exercise its tool discovery.

## Native API

For multiple interactions, start with the [native release service](../../examples/snippets/blood/host.blood).
It derives a zero-input read and a promotion that accepts a record. The
application assigns stable IDs, declares effects and installs separate
handlers for preview and promotion. Each binding checks admission on every call.

| Task | Blood API |
| --- | --- |
| Bind one normalized v1 contract | [`bind_contract`](../../blood/contract.blood) derives its ID and digest. Use `bind` when you already have trusted values. |
| Limit access | [`Binding`](../../blood/binding.blood) supports `.Direct`, `.Request` or `.Both`. Use `restrict` for narrower access and `revoke` to stop new calls. |
| Handle a call | `call` returns `.Returned` on success. `request` returns `.Proposed`. Both can report `.Denied`, `.ModeNotSelected` or `.Revoked`. |
| Compare identities | [`contract_identity` and `program_identity`](../../blood/identity.blood) hash normalized bodies. Use `parse_identity_json` for external JSON text. |
| Check values and upgrades | [`valid_schema` and `accepts_value`](../../blood/schema.blood) check portable data. [`schema_issue`](../../blood/schema_values.blood) returns the first failed rule and a path with dynamic keys and array indices redacted. [`compatible_contract`](../../blood/compatibility.blood) compares a caller contract with an offered one. |
| Author a service | [`@derive(boundary.Boundary)`](../../blood/derive.blood) produces a descriptor for `compile_service`. Use [`compile_interactions`](../../blood/author.blood) for explicit contracts. |
| Select handlers | [`project_interactions`](../../blood/projection.blood) selects aliases and modes. [`install_interactions`](../../blood/installation.blood) assigns live implementations. [`bind_projection`](../../blood/host.blood) checks the whole selection before returning a binding. |
| Make a typed call | [`typed_direct` and `typed_request`](../../blood/typed.blood) bind codecs to pinned aliases. The `_zero` variants omit the argument and send canonical null. |
| Cross a process boundary | [`checked_manifest`](../../blood/manifest.blood) verifies both Programs, the Catalog, Projection and binding digest. [`checked_invocation` and `checked_response`](../../blood/messages.blood) enforce pins, schemas and outcome rules. |
| Serve or discover a binding | [`serve_http`](../../blood/http.blood) frames a host-provided request. [Reach and Bus](../../blood/reach.blood) describe addresses and line messages. [`grant_session`](../../blood/harness.blood) narrows discovery and dispatch to a principal. |
| Prepare work | [Compose programs and projections](../../blood/compose.blood), [create a draft](../../blood/draft.blood), [analyze a plan](../../blood/plan_analysis.blood) and [preflight every step](../../blood/preflight.blood) against one live binding. |
| Evaluate changes | Compare [contract authority](../../blood/authority.blood) and [package file bytes](../../blood/content.blood) separately. The host owns file enumeration and path containment. |
| Observe work | [Read validation](../../blood/observed.blood) records point and query results. [Evidence](../../blood/evidence.blood) and [telemetry](../../blood/telemetry.blood) expose checked records and bounded reporting. |

### Approval and recovery

The [Control integration](../../blood/control_host_tests.blood) takes a checked
request through admission, proposal, approval, grant, lease, application and
receipt. A repeat request checks the original input and idempotency key.
Before applying an effect, check the current installation and the worker's
fence. Revoking a caller stops future invocations. The installation owns the
authority to complete or recover an existing attempt.

Persist each transition with compare-and-swap on the previous revision. The
[SQLite example](../../tests/process/blood/control/run.mjs) stores the journal
and commits a document update with its effect ledger. After a crash, recovery
uses that ledger to distinguish a committed write from an unstarted one.
The [receipt chain](../../blood/receipt.blood) can be checked against an
independent anchor. The host authenticates the anchor and supplies time,
policy, storage and effect-specific reconciliation.

## Serve a scoped session

Use [restore_grant](../../blood/grant.blood) with a trusted lookup that
reads the current grant, token hash and clock on every access. Keep the
bearer token out of storage. Use UTC timestamps with milliseconds as emitted
by `Date.toISOString()`. The host enforces location and resource policy.
Blood checks the snapshot against the parent binding, narrows the available
operations and rechecks access before dispatch. The [SQLite test](../../tests/process/blood/protocol/grants.mjs)
uses grants created by the TypeScript registry and restarts the Blood host.

- [MCP over stdio](../../tests/process/blood/mcp/main.blood) serves discovery,
  tools/list and tools/call using protocol 2026-07-28. The host supplies the
  principal and selects direct and request tools.
- [Native HTTP](../../tests/process/blood/http-native/main.blood) serves
  the manifest and checked invocations on a loopback listener.
- [Bus discovery](../../tests/process/blood/bus/main.blood) registers a
  verified Reach record over a Unix socket. Disconnecting removes registrations
  owned by that connection.

## Call the TypeScript app

For the [full deploy app](../../README.md#one-app-four-callers), also use
the [repository's Node version](../../.node-version), the pnpm version in
[package.json](../../package.json) and `just`.

```console
pnpm install --frozen-lockfile
just example-blood-interop
```

The [example](../../examples/concepts/blood/deploy.ts) builds two Blood callers
from the app's existing bindings. Look for three results.

| Compiled interface | Actor supplied by the host | Result |
| --- | --- | --- |
| Agent | Agent | `preview` returns `v2`. |
| Owner | Agent | `promote` returns `CALL_NOT_ADMITTED`. The handler never runs. |
| Owner | Owner | `promote` returns `v2` and changes production. |

The generated agent service has only `read`, `logs` and `preview`. The second
call deliberately gives the agent the owner's interface. Having the method
available at compile time still leaves the host in charge of admission.

## Calls between languages

The [native host test](../../tests/process/blood/native/run.ts) starts a Blood
release service that builds its own manifest. TypeScript, Blood and Rust each
call this service. The [Todo test](../../tests/process/blood/caller/run.ts)
runs callers in all three languages against TypeScript and Rust. The operations
vary by pair. For example, Rust checks one typed list call on each Todo host.

- **Blood to TypeScript or Rust.** The [generator](../../examples/concepts/blood/caller/generate.ts)
  turns a checked binding manifest into a Blood service, JSON types and a
  transport layer. See the [generated Todo caller](../../examples/concepts/blood/caller/generated.blood).
  The same binary calls both hosts across all seven Todo actions.
- **Blood to TypeScript, request only.** The [proposal example](../../tests/process/blood/caller/request.ts)
  gives the caller `request_create` and no direct `create` method. The TypeScript
  host can return a preview, deny the actor or revoke access. The test counts
  proposals separately from writes.
- **TypeScript to Blood.** A [TypeScript client](../../tests/process/blood/host/run.ts)
  calls [a native pricing service](../../examples/concepts/blood/host/host.blood).
  The host checks the binding and order, then either denies the caller, quotes
  a price or reports insufficient stock. TypeScript provides the contract
  and embeds its identity at build time. The launcher supplies the actor
  separately from the order.

The pricing service uses ordinary Blood types. A quote can either return a price
or report a shortage.

```blood
@derive(Boundary)
pub service Pricing {
    fn quote(order: Order) -> Quote fails { Shortage }
}
```

The [derive](../../examples/concepts/blood/host/derive.blood) reports the
operation name, arity and type names. The [TypeScript declaration](../../examples/concepts/blood/host/shop.ts)
supplies the schemas and the list of resources the operation reads.

### How a call crosses the process boundary

The [local bridge](../../examples/concepts/blood/bridge.ts) starts one process
per call. It sends the full live manifest for independent validation in Blood.
[Blood](../../examples/concepts/blood/caller/wire.blood) checks the contract
digest and, for requests, the control digest. It constructs the
[Handoff invocation](../reference/handoff.md) and sends it over standard input
and output. The bridge compares it with the invocation the SDK expected before
forwarding it.

Blood decodes the reply and checks its identity and outcome. TypeScript checks
the round trip and validates the result against the exact invocation and schemas.
If the reply disappears after a write, the caller reports uncertainty. The test
reads the list to confirm one write and makes no automatic retry.

## Test the integration

`just blood-check` checks, lints and tests the library and standalone host.
`just test-blood` also runs both deploy examples, builds the
[Rust Todo fixture](../../tests/typescript/cross-language/README.md) with the
repository's Rust toolchain and exercises both call directions. It also
checks that an unselected method fails to compile, and that malformed frames,
stale identities and substituted replies are refused.

The normal TypeScript tests check generator output against the committed Todo
service. After an intentional contract change, review the source, run
`pnpm exec tsx tests/process/blood/caller/run.ts --write` and inspect the diff.
The reviewed scenario stays independent of generation.

For the additional conformance and model checks, supply a Git checkout of
[Blood v0.0.19](https://github.com/anomalyco/blood/tree/2d107f137191b2c89b36998034017627a48fbf34).
The runner verifies the commit and extracts the regex and verification packages
into temporary workspaces using Git and tar.

```console
git clone --depth 1 --branch v0.0.19 https://github.com/anomalyco/blood.git ../blood-v0.0.19
BLOOD_SOURCE=../blood-v0.0.19 just test-blood-conformance
```

The [Blood conformance tests](../../tests/process/blood/core/check.ts) use
reviewed cases for identity, compatibility, restriction and fault handling.
The [finite model](../../tests/process/blood/verify/main.blood) explores one
interaction, a parent and child binding and one logical attempt. It checks
that denial and revocation prevent dispatch and that losing a reply cannot
double the effect under the model's assumptions. It assumes the attempt's
status survives response loss. It does not cover crashes or concurrent writers.

The same 108 admission and revocation schedules run against the native Blood
and TypeScript hosts. The [Control crash test](../../tests/process/blood/control/run.mjs)
separately kills and restarts a process after the attempt, effect and receipt.

Run `just blood-ci` for the full Blood test set, including `just test-blood-typed`
and `just test-blood-wasm`. Set `BLOOD_SOURCE` as above and provide
`wasm-ld` 23 or newer through PATH or `BLOOD_WASM_LD`. The Wasm test builds
an import-free guest from the archive and checks all 72 compatibility cases.
`just bench-blood` times TypeScript and native Blood with decoded values and
Blood Wasm with JSON bytes. These are distinct entry costs, so treat the timings separately.

## Limits

- Blood 0.0.19 is experimental. The [schema matcher](../../blood/schema_pattern.blood)
  supports a subset of ECMAScript patterns, including anchors, ASCII classes,
  Unicode-aware dot, groups, alternation, UUID and email patterns. Unsupported
  lookarounds, backreferences, Unicode property escapes and excessive
  expansion are refused.
  Use normalized, sorted effects for identity and finite binary64 JSON numbers.
- The native derive handles zero or one input, closed records, supported
  numbers, strings, booleans, vectors, fixed arrays and named failure details.
  The TypeScript generator for the Todo example has a narrower profile with
  one mode per service, closed records and a single string preview for requests.
  Select explicit contracts for unsupported declarations.
- Handoff checks identity and data. Hosts authenticate issuers, principals and
  transports. The selected manifest cannot reconstruct a larger installation
  from its digest. The HTTP and Bus APIs leave socket ownership to the host.
  The native socket examples are bounded fixtures. Hosts supply authentication,
  durable storage and daemon supervision.
- Control's stored aggregate is specific to Blood. The SQLite recovery example
  and the native binding integration are separate tests. Arbitrary external
  effects need their own durable evidence and reconciliation.
- Plan analysis and preflight run no effects. MCP task extensions, Electron
  and JavaScript framework integrations remain outside this package.
  Telemetry aggregates a single trusted projection cohort.
- [WIT projection](../../blood/wit.blood) and [component inspection](../../blood/wasm_component.blood)
  check the supported synchronous string ABI. Unsupported component forms
  fail closed. The host must validate the same bytes, enforce resource
  limits and execute the component. The [component tests](../../tests/process/blood/plugin/check.mjs)
  use Jco. The compatibility guest exercises a standalone Wasm module.

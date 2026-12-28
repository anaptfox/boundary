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

Copy the [Blood sources](../../blood/) from a pinned checkout into a
`boundary/` directory alongside your `app/` directory. Include
[LICENSE](../../LICENSE) and [NOTICE](../../NOTICE) when redistributing the code.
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

## Native API

| Task | Blood API |
| --- | --- |
| Bind one normalized v1 contract | [`bind_contract`](../../blood/contract.blood) derives its ID and digest. Use `bind` when you already have trusted values. |
| Limit access | [`Binding`](../../blood/binding.blood) supports `.Direct`, `.Request` or `.Both`. Use `restrict` for narrower access and `revoke` to stop new calls. |
| Handle a call | `call` returns `.Returned` on success. `request` returns `.Proposed`. Both can report `.Denied`, `.ModeNotSelected` or `.Revoked`. |
| Compare identities | [`contract_identity` and `program_identity`](../../blood/identity.blood) hash normalized bodies. Use `parse_identity_json` for external JSON text. |
| Cross a process boundary | [`invocation`, `matches_invocation`, `reply` and `correlates`](../../blood/handoff.blood) check the identity fields. Check result schemas and fault legality separately. |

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
per call. It supplies the current binding, installation and handler identities.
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

## Limits

The native package handles one interaction per binding. The host validates
input and output schemas, selects trusted handlers and keeps proposals free
of direct effects. A local proposal has no durable approval journal.
Revocation stops later calls and leaves work already running alone.

Identity functions accept normalized contract bodies. They check the envelope
and require sorted, distinct reads and changes. Validate the schemas and
resource expressions before hashing. The numeric subset covers safe integers
and positive single-digit mantissas in normalized scientific notation with
exponents from +21 through +99.

The process examples use a trusted manifest issuer, a local standard I/O
bridge and TypeScript validation. The pricing host implements one direct
operation. Cross-language request mode is tested against TypeScript only.

The generator accepts one mode per service and requires exact contract digests.
It supports the examples' closed records with required fields, strings, string
enums, booleans and arrays. The host checks nonempty Todo titles. Direct
operations share a declared error schema or have none. A request service
accepts one action with a string preview. The separate compatibility experiment
uses normalized test contracts and limited numeric, pattern and effect rules.
Keep it out of live admission decisions.

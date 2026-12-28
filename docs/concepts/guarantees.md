---
title: "Guarantees and counterexamples"
description: "Separate what Boundary proves at the contract seam from the evidence your application must still supply."
---

# Guarantees and counterexamples

A caller expects `{ imageId, width, height }`. A worker declares `{ jobId }`. Boundary refuses that connection before a single handler runs. Now suppose the worker declares `{ imageId, width, height }` and returns valid numbers—for an upside-down, blurry thumbnail. No contract check can see blurry pixels.

Great tools are honest about where their guarantees end. This page draws that line sharply. *(See [Availability and support](./current-status.md) for current release status.)*

> **Core conservation law:** A successful Binding and invocation conserve one selected expected interaction surface through one explicitly pinned actual realization—without silently substituting caller identity, mode, input, context, or live Installation.

## Predict the outcome

| Situation | What Boundary establishes |
| --- | --- |
| Worker declares `{ jobId }` where caller expects thumbnail dimensions | `unrealized` report; no Binding, zero dispatches |
| Handler declares `changes: ["suggestions", "document"]` where caller expects `["suggestions"]` | `unrealized: incompatible-contract`; no Binding |
| Handler declares valid output but returns malformed data at runtime | Invalid-realization fault with `certainty: "unknown"` (never disguised as a domain error) |
| Handler returns valid dimensions for a blurry image | Contract passes; visual quality requires your own tests |
| Caller selects 2 interactions; Installation implements only 1 | Atomic failure (`unrealized`); no partial Caller |
| Connection drops after a mutation may have started | `certainty: "unknown"` (or durable `uncertain` in Control); never automatic permission to retry |
| A multi-step Plan fails preflight on step 3 of 3 | Atomic preflight failure; steps 1 and 2 never start |

## 1. Compilation, Projections, and Plans

Boundary guarantees:
- Host-authored interaction IDs are preserved byte-for-byte.
- Every normative contract field (input, output, declared errors, `reads`, `changes`, optional `idempotencyKey` and `compensates`) participates in deterministic content-addressed identity (`sha256:`).
- Projections select only explicit interactions and nonempty modes; Projection identity covers only its selected surface (not unrelated Program interactions or runtime availability).
- Projection set algebra (`pick`, `omit`, `union`, `intersect`) is pure, deterministic, and rejects conflicting identities.
- Plans are acyclic, handler-free DAGs; `preflightPlan` checks every step against a Binding atomically before step 1 begins.

Compilation does not make an interaction executable, and Projection selection does not grant authority.

## 2. Installation, Binding, and Revocation

Binding checks every entry in a Projection atomically and pins:
- one Projection digest and one live Installation identity;
- each expected interaction contract to one compatible actual contract and realization ID;
- each expected mode (`direct` / `request`) to one installed contribution (plus public preview contract for `request`).

There is no partial Binding, silent latest-version following, or automatic rebinding. For live upgrades, `createBindingSlot` swaps atomically and leaves the previous live Binding intact if the new Installation fails to bind.

Revocation controllers stay host-held (never attached to execution objects passed to adapters) across three distinct tiers:
- **Binding revocation** disables one caller surface and any restricted children (`restrictBinding`); it never revokes already-persisted Control authority.
- **Authority-root revocation** pairs a host-derived `revocationKey` (pinned once under `proposalDigest` for Control) with stateless host `isRevoked` seams: Binding `isRevoked(context)` fences `direct` and `request` calls on the caller surface, while Control `isRevoked(key)` fences `request`, `approve`, `grant`, and pre-apply `execute` (re-checked after `createAttempt` and before `apply`), and **read-only `reconcile` explicitly bypasses the fence**. Pre-fence in-flight `AttemptRecord` IDs form a finite upper bound on residual commits that may still resolve.
- **Installation revocation** disables every Binding, Control execution, and reconciliation pinned to that Installation (stranding any unresolved uncertain attempts on that Installation).
- Revocation blocks future admissions and pre-attempt executions; it cannot retroactively cancel work already in flight, and Boundary kernels do not store durable revocation lists internally.

Module-private `WeakSet`, `WeakMap`, and private `Symbol` authenticity checks stay fail-closed. A rejection-only diagnostic signal separates forged artifacts (`FORGED_DEFINITION`) from dual-loaded Boundary packages (`DUPLICATE_BOUNDARY_INSTANCE`); carrying that diagnostic signal never grants trust.

## 3. Invocation and Typed Outcomes

Before dispatching to a handler or request planner, Boundary checks:
- the handle belongs to this Binding and permits the requested mode;
- input satisfies both expected and pinned actual schemas;
- host admission receives the validated input, inert policy view, and ephemeral caller context (and in `bindAuthorizedProjection`, narrows to typed `AuthorizedContext`).

Returned values and declared errors are validated before reaching the caller. On `caller.try.*`, outcomes are strictly discriminated:
- `ok`: validated output;
- `declared-error`: validated expected domain error;
- `denied`: rejected by admission (`certainty: "not-started"`);
- `fault`: infrastructure, revocation, or invalid-realization failure carrying explicit `certainty`.

Context is opaque and ephemeral: Boundary never persists, hashes, or serializes it.

## 4. Remote Handoff

**Handoff** is the only layer that accepts untrusted serialized invocation data. It verifies version, Binding identity, exact pins, mode, and input before creating an opaque checked invocation. Transports only frame bytes.

Remote clients pin a Binding manifest digest; replacing an Installation produces `stale` and requires an explicit re-handshake.

## 5. Failure Truth and Certainty

Direct outcomes distinguish four states of knowledge (`Certainty`):
- `not-started` — failed validation, admission, or revocation before dispatch;
- `not-completed` — dispatcher proved the effect did not finish;
- `completed` — validated completion;
- `unknown` — execution may have started and direct evidence cannot establish what happened.

In **Control**, durable terminal states are:
- `completed` — `apply` returned, output validated, `verify` passed, and a receipt persisted;
- `not-applied` — reconciliation established the effect did not occur;
- `uncertain` — the effect may have started and available evidence cannot prove the final state.

**Neither `unknown` nor `uncertain` is permission to retry.**

Control's idempotency, preconditions, and audit guarantees depend on explicit host-owned state:
- **Irreducible host statefulness (`>= n` bits):** stateless bearer tokens alone cannot enforce `n` independently consumable one-use grants or exact-once execution; durable host state in `ControlJournal` (or an external Arbiter) is an information-theoretic requirement.
- **`notAppliedFence` retention >= envelope TTL:** settling to `not-applied` refuses while an attempt lease is live and permanently tombstones `(requestedBy, interactionId, idempotencyKey)` so delayed queued envelopes fail closed (`CONTROL_IDEMPOTENCY_FENCED`) and cannot apply alongside a fresh retry. Hosts that ever TTL-prune tombstones must reject requests or envelopes older than tombstone retention.
- **Commit-time `preconditions`:** journal-private, non-null data-only `preconditions` (never projected onto `PublicProposal`) are evaluated by host-owned `checkPrecondition` at both `plan` arrival and `execute` preflight before `createAttempt` or external budget debit (`certainty: "not-started"`).
- **Terminal-only receipt chaining:** opt-in journal-atomic `sequence`, `prevReceiptDigest`, and `receiptDigest` (`boundary.control-receipt/v1`) detect mutation, middle deletion, reordering, splicing, and genesis tampering; **without an external head anchor**, tail truncation or rewriting the whole chain cannot be detected.
- **Projected-only remote views:** remote-facing proposals and receipts must project public data only (never raw host secret state); revoking keys or Bindings never unlearns data already synced.

## What passing every check does *not* prove

Passing every Boundary check does **not** prove:
- that a handler implements the intended business logic;
- that declared `reads`, `changes`, `idempotencyKey`, or `compensates` traits exhaust actual side effects;
- that your authorization policy or `checkPrecondition` logic covers every domain invariant, or prevents external non-Boundary writes;
- that per-host public projection prevents **multi-host mosaic disclosure** when one caller or agent pools replicas or receipts from multiple hosts to infer a joint secret;
- that single-host `preconditions` prevent **cross-host torn reads** across independent hosts without a shared causal cut or single-valued head key;
- that a receipt chain without an external head anchor is free from tail truncation or full-chain rewrite;
- that a database, network, or third-party API behaved correctly;
- that two contract-compatible implementations behave identically;
- that a deployment is secure or production-ready.

Those remain application testing and operational obligations. Use `@foxworth/boundary/testing` alongside your domain tests to verify handlers against their declared contracts.

## Conformance scope

Shared JSON conformance vectors verify that TypeScript and Rust agree on exact identity, contract compatibility, Projection, Installation, Binding, Handoff, Plan, Certainty, and Control laws for the covered vectors. [Blood](../guides/blood.md#test-the-integration) checks normalized identities, restriction, admission and fault cases. Its compatibility matcher is a test fixture. These checks cover the tested cases and leave host domain logic to application tests.

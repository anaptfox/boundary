---
title: "3. Control and recovery"
description: "Authority, proposal, grant, effect, and reconciliation for consequential interactions."
---

# 3. Control and recovery

**Status:** Current and normative.

## Capability separation

The direct Host module MUST NOT depend on or re-export Control. Request-mode
Installation contributions MUST be owned by `@foxworth/boundary/control/host` and MUST
have create-proposal authority only.

Portable `ControlReader` observation is `get`, `status`, and `list`. Those
methods MUST NOT approve, grant, execute, or reconcile. A native host MAY add
bounded pagination (`page`) that is not a portable Control interaction and MUST
NOT broaden Reader authority or imply Admin capability. `ControlAdmin` MUST
own `approve`, `grant`, `execute`, and `reconcile`. `caller.request` MUST
create a proposal only and MUST NOT be a Reader or Admin capability.

## Request order

A request MUST execute this order:

1. validate the version 1 Binding pins, exact mode, input arity, and input;
2. evaluate Binding admission (including any stateless `isRevoked` seam);
3. resolve optional `idempotencyKey` (from explicit request metadata or declared
   `contract.idempotencyKey`) and check any host `isRevoked(revocationKey)` seam;
4. call and validate `plan` against current host reality, and evaluate any
   supplied `preconditions` via host-owned `checkPrecondition`;
5. evaluate Control request policy against the exact proposal candidate (including
   on exact idempotent replay);
6. persist the private proposal (or return the existing proposal on exact replay,
   failing closed on mismatch or `notAppliedFence` tombstone); and
7. return its public form.

Admission denial, revocation fencing, idempotency conflicts, precondition
failures, Control policy denial, and planning/validation/journal faults MUST
remain distinct. `plan` MUST NOT perform the target effect. A successful
proposal outcome has certainty `not-started` for the target interaction.

Request is a mode of the original interaction. It MUST NOT create a synthetic
interaction identity. A target contract change is a normal versioned break.

## Realization contract

A controlled target MUST supply `plan`, `apply`, `verify`, and `reconcile`,
schemas for private state and public preview, and a digest of its packaged
executable realization. Function source MUST NOT be hashed as artifact identity.

`boundary.control-realization/v1` MUST hash exactly the static identity fields
`interactionId`, `interactionContractDigest`, `realizationDigest`, `stateSchema`, and
`previewSchema`. The Installation identity and final runtime pins MUST NOT enter
this digest: an Installation digest already contains the Catalog's control
digest, so including it would create an identity cycle.

After admission, Host MUST supply a frozen `RequestInvocationPolicy` containing
request mode, Binding and Projection digests, Installation ID and digest,
selected expected and actual Program and contract digests, the full
`installationProgramDigest`, interaction ID, and request Realization ID. Control MUST combine those pins with the execution Realization
ID, packaged control realization digest, and static control digest in the exact
`ControlTarget`; its `programDigest` MUST identify the full installation Program,
while `expectedProgramDigest` and `actualProgramDigest` identify the selected
Programs. Every durable Control record MUST repeat that target identity.

Private input, baseline, state, and optional `preconditions` MUST remain
journal-private. Public proposals MUST contain only host-designated public
subject, baseline summary, effects, and preview. Remote-facing receipts and
public proposals MUST project public data only and MUST NEVER expose raw host
secret state.

## Durable records version 1

Proposal, approval, grant, attempt, and receipt records MUST use version 1 and
pin the full actual `installationId`, `installationDigest`, Program and contract
identity, request and execution Realization IDs as applicable, control digest,
actor, and phase identities. `bindingDigest` MAY remain as origin correlation;
durable execution authority MUST NOT depend on continued Binding liveness.

Proposal identity MUST use `boundary.control-proposal/v1`. Version 1 is the only
Control record format. Unknown or future versions MUST be rejected. Optional
fields `idempotencyKey`, `preconditions`, and `revocationKey` on `ControlRequest`
and `ProposalRecord` MUST be omitted from canonical proposal identity when absent
so existing version 1 digests remain unchanged. When present, `revocationKey`
MUST enter `proposalDigest` as the single source of truth; approval, grant, and
execution MUST verify that digest rather than trusting unpinned caller metadata.

Approval, grant, and execution MUST recompute proposal integrity. `approve`
MUST create no grant or attempt. `grant` MUST create no attempt. A redeployed
Installation MUST NOT execute an old grant by matching only interaction ID or
structurally compatible contract.

Caller context MUST be supplied explicitly to execute and reconcile, reach
native hooks by exact reference, and remain absent from every durable record.

## Revocation tiers and FenceBound

Control and host lifecycle MUST enforce three distinct revocation tiers:

1. **Binding revocation:** disables one caller surface and any restricted
   children. Binding revocation MUST NOT revoke already-persisted Control
   authority; `bindingDigest` remains origin correlation only.
2. **Authority-root revocation:** scopes durable authority to an optional opaque
   ASCII `revocationKey` on `ControlRequest` and `ProposalRecord` (pinned once
   under `proposalDigest` and verified by `verifyProposalIntegrity`). A stateless
   host-supplied `isRevoked(key)` predicate MUST be checked uniformly across
   `request`, `approve`, `grant`, and pre-attempt `execute` (before
   `createAttempt`), and MUST be **explicitly bypassed by read-only `reconcile`**.
   When `revocationKey` is revoked, no new proposals, approvals, grants, or
   attempts for that key MAY proceed; the pre-fence in-flight `AttemptRecord`
   IDs already persisted for that `revocationKey` form the exact finite
   `FenceBound` residual inventory that may still resolve.
3. **Installation revocation:** tears down all Bindings and Control execution
   for that Installation.

Boundary kernels do not store revocation lists internally; the host or an
explicit Arbiter owns durable monotone revocation state and positive active-root
membership.

## Caller idempotency and not-applied fencing

A `ControlRequest` and `ProposalRecord` MAY carry an optional opaque
`idempotencyKey` (omitted when absent). When a contract declares
`contract.idempotencyKey`, Control MUST also auto-extract that key from
validated input if no explicit key overrides it. Idempotency MUST be uniquely
scoped by `(requestedBy, interactionId, idempotencyKey)`.

- **Exact replay:** when an active or prior proposal exists for `(requestedBy,
  interactionId, idempotencyKey)` with matching input, target pins, and
  `preconditions`, Control MUST re-check `policy.request` and return the
  existing public proposal without creating a duplicate proposal or attempt.
- **Conflict:** any mismatch in input, target pins, or `preconditions` for an
  existing `(requestedBy, interactionId, idempotencyKey)` MUST fail closed with
  `CONTROL_IDEMPOTENCY_CONFLICT` and certainty `not-started`.
- **Permanent `not-applied` fence (`notAppliedFence`):** settling an attempt or
  key to `not-applied` MUST refuse while an attempt lease is live/in-flight and
  MUST permanently record a tombstone for `(requestedBy, interactionId,
  idempotencyKey)`. Delayed original envelopes arriving later from mailboxes or
  couriers MUST be rejected so they can never commit alongside a fresh-key retry.
  If a host ever TTL-prunes `notAppliedFence` tombstones, the host MUST reject
  requests or envelopes older than its tombstone retention window.

## Host-owned commit-time preconditions

A `ControlRequest` and `ProposalRecord` MAY carry optional journal-private,
data-only `preconditions` (`JsonValue`), omitted from `PublicProposal` and
included in `proposalDigest` only when present. The host owns evaluation via
`checkPrecondition` against live authoritative host state (failing closed to
`plan.baseline` comparison when no explicit hook is supplied). Control MUST
evaluate `checkPrecondition` at **both** `plan` arrival and `execute` preflight
(before `createAttempt` and before any external budget debit), rejecting stale
state with `CONTROL_PRECONDITION_FAILED` and certainty `not-started`.

## Attempt and lease law

Grant integrity, expiration, `isRevoked(revocationKey)`, policy, and
pre-attempt `checkPrecondition` MUST be checked before an attempt exists. An
attempt MUST be persisted before `apply` begins. Its lease MUST use journal
compare-and-swap, expiry, renewal, and a monotonically increasing fencing token,
and MUST be rechecked immediately before `apply`.

An active lease MUST NOT be reconciled or settled to `not-applied`. An expired
active attempt MUST become uncertain before reconciliation. Recovery MAY
inspect reality but MUST NOT call `apply`.

## Outcomes

```ts
type EffectResult<T> =
  | { status: "completed"; value: T; receipt: Receipt }
  | { status: "uncertain"; attempt: AttemptRef<T> }
  | { status: "not-applied"; reason: string };
```

`uncertain` is the durable form of an invocation's `unknown` certainty: the
same fact, persisted with an attempt reference so it can be reconciled.

`AttemptRef<T>` preserves the output relation in the native TypeScript API only.
That phantom relation is absent from durable records and wire schemas; decoded
references and string IDs retain `unknown`. Rust's native Control output
behavior is unchanged. The relation grants no authority and does not replace
runtime identity or output validation.

After an attempt exists, failures in `apply`, output validation, verification,
clock, lease, or journal persistence MUST remain uncertain unless durable
evidence proves completion or non-application.

Completion requires validated output, verifier success, and a persisted
receipt. A completed replay MUST return the original value and receipt without
calling `apply`. Reconciliation MAY return completed, not applied, or continued
uncertainty and MUST never perform the effect.

## Terminal receipt hash-chaining

A journal MAY enable optional hash-chaining for **terminal receipts only**
(`completed` receipts; intermediate `uncertain` states MUST NOT enter the
chain). When enabled, the journal MUST assign inside `createReceipt` atomically:

- `sequence`: 1-based positive integer monotonic within the journal chain;
- `prevReceiptDigest`: the preceding terminal receipt's `receiptDigest`, omitted
  if and only if `sequence === 1`; and
- `receiptDigest`: SHA-256 digest under domain `boundary.control-receipt/v1`.

When receipt chaining is disabled, all three fields MUST be omitted so version 1
receipts remain byte-identical. Verification of a receipt sequence detects
in-place mutation, middle deletion, reordering, splicing, and genesis tampering;
however, tail truncation or rewriting the entire chain is detectable **only**
against an externally held head anchor. Remote-facing receipts MUST project
public data only and MUST NOT carry raw host secret state.

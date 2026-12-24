---
title: "3. Control and recovery"
description: "Authority, proposal, grant, effect, and reconciliation for consequential interactions."
---

# 3. Control and recovery

**Status:** Current and normative.

## Capability separation

The direct Host module MUST NOT depend on or re-export Control. A Request-mode
Installation contribution MUST come from `@foxworth/boundary/control/host` or from a
request function the host supplies, and MUST have create-proposal authority only.
A host that supplies its own request function owns approval, execution and
recovery for it. Steps 1 and 2 of the request order below still apply to it, and
Boundary validates the returned value against its preview schema. The remaining
steps and later sections apply to Control.

Portable `ControlReader` observation is `get`, `status`, and `list`. Those
methods MUST NOT approve, grant, execute, or reconcile. A native host MAY add
bounded pagination (`page`) that is not a portable Control interaction and MUST
NOT broaden Reader authority or imply Admin capability. `ControlAdmin` MUST
own `approve`, `grant`, `execute`, and `reconcile`. `caller.request` MUST
create a proposal only and MUST NOT be a Reader or Admin capability.

## Request order

A request MUST execute this order:

1. validate the version 1 Binding pins, exact mode, input arity, and input;
2. evaluate Binding admission (including any stateless Binding `isRevoked(context)` seam);
3. resolve and validate optional `idempotencyKey` (from explicit request metadata
   and/or declared `contract.idempotencyKey`, failing closed if both are present
   and disagree or if a declared path is missing/invalid), validate optional
   `revocationKey` (host-derived from authorized context, never read from input
   or `requestMeta`), and validate optional `preconditions` (forbidding `null`);
4. check `notAppliedFence` for `(requestedBy, interactionId, idempotencyKey)`
   (failing closed with `CONTROL_IDEMPOTENCY_FENCED` if tombstoned) and look up
   any existing proposal for `(requestedBy, interactionId, idempotencyKey)`:
   - on **exact match** (matching input, target pins, `preconditions`, and
     `revocationKey`): check `isRevoked(existing.revocationKey)` (fail-closed)
     and re-evaluate `policy.request` against the **stored** proposal, then
     return `publicProposal(existing)` **without calling `plan`** (even if host
     state has advanced since creation; pinned preconditions are re-checked at
     execute time, and an active attempt lease does not reject exact replay);
   - on **mismatch**: fail closed with `CONTROL_IDEMPOTENCY_CONFLICT`
     (`certainty: "not-started"`);
5. for a new proposal: check `isRevoked(revocationKey)` (fail-closed), evaluate
   `checkPrecondition(phase: "plan")` (or fall back to comparing `plan.baseline`
   after planning when no hook is supplied), and call and validate `plan`
   against current host reality;
6. evaluate Control request policy against the exact proposal candidate;
7. persist the private proposal; and
8. return its public form.

Admission denial, revocation fencing, idempotency conflicts, fenced keys,
precondition failures, Control policy denial, and planning/validation/journal
faults MUST remain distinct. `plan` MUST NOT perform the target effect. A
successful proposal outcome has certainty `not-started` for the target
interaction.

When surfaced across Handoff, request-mode `CONTROL_IDEMPOTENCY_CONFLICT`,
`CONTROL_IDEMPOTENCY_FENCED`, and `CONTROL_PRECONDITION_FAILED` map to typed
`fault` outcomes with `certainty: "not-started"` and causes
`idempotency-conflict`, `idempotency-fenced`, and `precondition-failed`
respectively (keeping Host free of Control dependencies).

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

Private input, baseline, state, and optional `idempotencyKey`, `preconditions`,
and `revocationKey` MUST remain journal-private and MUST be excluded from
`PublicProposal`. Public proposals MUST contain only host-designated public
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
2. **Authority-root revocation:** separates caller-surface fencing from durable
   Control fencing:
   - Caller-surface (`direct` and `request`) fencing uses the Binding
     `isRevoked(context)` seam specified in [section 4](./04-projections-handoffs-and-conformance.md#binding-is-total-and-live).
   - Durable Control fencing pairs a host-derived `revocationKey` on
     `ControlRequest` and `ProposalRecord` (pinned once under `proposalDigest`
     and verified on approval, grant, and execution) with a stateless
     host-supplied `isRevoked(key)` predicate checked uniformly across
     `request`, `approve`, `grant`, and `execute` — and **explicitly bypassed by
     read-only `reconcile` and existing-attempt replay**.
   - `revocationKey` MUST be host-derived from authorized context and MUST NOT
     be read from caller `input` or `requestMeta`. For multi-hop delegated
     descendants, the host MUST pin the canonical root key (`rootId`) derived
     from the verified delegation chain so stateless `isRevoked(key)` atomically
     fences the entire subtree at any hop depth.
   - `isRevoked` MUST fail closed: if `isRevoked` throws or a host's positive
     active-root check does not recognize the key, Control MUST treat it as
     revoked (`certainty: "not-started"`).
   - To close the race between `revoke(key)` snapshotting in-flight attempts and
     a concurrent `createAttempt`, `execute` MUST re-check
     `isRevoked(proposal.revocationKey)` **after `createAttempt` and before
     `apply`** (alongside the attempt lease re-check). If revoked there,
     `execute` MUST settle the attempt to `not-applied` without calling `apply`.
     Pre-fence in-flight `AttemptRecord` IDs persisted for that `revocationKey`
     form a finite **upper bound** (`FenceBound`) on residual commits that may
     still resolve.
3. **Installation revocation:** tears down all Bindings, Control execution, and
   reconciliation for that Installation (stranding any unresolved uncertain
   attempts on that Installation).

Boundary kernels do not store revocation lists internally; the host or an
explicit Arbiter owns durable monotone revocation state and positive active-root
membership.

## Caller idempotency and not-applied fencing

A `ControlRequest` and `ProposalRecord` MAY carry an optional journal-private
`idempotencyKey` (omitted when absent; distinct in Rust from the execute-level
`InteractionIdempotencyKey` and named `request_idempotency_key` there). Both
`idempotencyKey` and `revocationKey`, when present, MUST be 1–256 printable
non-whitespace ASCII characters (`0x21..=0x7E`, identical validation in TS and
Rust); invalid keys fail closed with `CONTROL_INVALID_IDEMPOTENCY_KEY` or
`CONTROL_INVALID_REVOCATION_KEY`.

When the actual contract declares `contract.idempotencyKey`, Control MUST
extract that dotted input path from validated input:
- if the path is missing, resolves to a non-string, or fails key validation,
  Control MUST fail closed with `CONTROL_INVALID_IDEMPOTENCY_KEY`;
- if both `requestMeta.idempotencyKey` (or explicit `ControlRequest.idempotencyKey`)
  and `contract.idempotencyKey` resolve and disagree, Control MUST fail closed
  with `CONTROL_INVALID_IDEMPOTENCY_KEY`.

Idempotency MUST be uniquely scoped by `(requestedBy, interactionId,
idempotencyKey)`:

- **Exact replay:** when a non-fenced proposal exists for `(requestedBy,
  interactionId, idempotencyKey)` with matching input, target pins,
  `preconditions`, and `revocationKey` (including while an attempt lease is
  active), Control MUST check `isRevoked(existing.revocationKey)`, re-evaluate
  `policy.request` against the stored proposal, and return the existing public
  proposal without calling `plan` or creating a duplicate proposal or attempt.
- **Conflict:** any mismatch in input, target pins, `preconditions`, or
  `revocationKey` for an existing `(requestedBy, interactionId, idempotencyKey)`
  MUST fail closed with `CONTROL_IDEMPOTENCY_CONFLICT` (`certainty:
  "not-started"`).
- **Permanent `not-applied` fence (`notAppliedFence`):** settling an attempt to
  `not-applied` MUST refuse while an attempt lease is live/in-flight and MUST
  permanently record a tombstone for `(requestedBy, interactionId,
  idempotencyKey)`. Delayed original envelopes arriving later from mailboxes or
  couriers MUST fail closed with `CONTROL_IDEMPOTENCY_FENCED` (`certainty:
  "not-started"`) so they can never commit alongside a fresh-key retry. If a
  host ever TTL-prunes `notAppliedFence` tombstones, the host MUST reject
  requests or envelopes older than its tombstone retention window.

## Host-owned commit-time preconditions

A `ControlRequest` and `ProposalRecord` MAY carry optional journal-private,
non-null, data-only `preconditions` (`JsonValue`), omitted from `PublicProposal`
and included in `proposalDigest` only when present. Passing `preconditions:
null` MUST be rejected with `CONTROL_INVALID_PRECONDITION` (preserving exact TS
and Rust `Option<JsonValue>` parity; absence omits the field).

The host owns evaluation via `checkPrecondition` against live authoritative host
state (receiving live `context`). Control MUST evaluate `checkPrecondition` at
**both** `plan` arrival (`phase: "plan"`) and `execute` preflight (`phase:
"execute"`, before `policy.preflight`, before `createAttempt`, and before any
external budget debit), rejecting stale state with `CONTROL_PRECONDITION_FAILED`
and `certainty: "not-started"`. When a caller supplies `preconditions` against a
hook that omits `checkPrecondition`, Control MUST fail closed by comparing
`jsonEquals(plan.baseline, preconditions)` at `plan` time and re-running the
side-effect-free `hook.plan` to compare `jsonEquals(freshPlan.baseline,
proposal.preconditions)` at `execute` time.

## Attempt and lease law

`execute` MUST follow this exact pre-attempt order:

1. load and verify proposal/grant integrity (`proposalDigest`, `grant`);
2. check for an existing attempt replay (`completed`, `not-applied`, or
   `uncertain`) — existing-attempt replay bypasses `isRevoked` just like
   `reconcile`;
3. verify `grant.expiresAt`;
4. check `isRevoked(proposal.revocationKey)` (fail-closed);
5. evaluate `policy.execute`;
6. evaluate `checkPrecondition(phase: "execute")` (or pure re-plan baseline
   fallback);
7. evaluate `policy.preflight` (receiving `{ proposal, grant, context }`);
8. verify current Installation/Binding pins and re-check `grant.expiresAt`;
9. persist the `AttemptRecord` (`createAttempt`);
10. re-check the attempt lease AND re-check `isRevoked(proposal.revocationKey)`
    immediately before `apply` — if revoked after `createAttempt`, settle the
    attempt to `not-applied` and return without calling `apply`;
11. run `apply`, validate output, run `verify`, and commit the receipt.

An attempt MUST be persisted before `apply` begins. Its lease MUST use journal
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
- `receiptDigest`: SHA-256 digest under domain `boundary.control-receipt/v1`
  over the canonical JSON of the complete `ReceiptRecord` **without
  `receiptDigest`** (including `sequence` and, when `sequence > 1`,
  `prevReceiptDigest`).

When receipt chaining is disabled, all three fields MUST be omitted so version 1
receipts remain byte-identical. Chain verification accepts an optional external
head anchor `{ expectedHeadDigest: Sha256Digest, expectedHeadSequence: number }`
and detects in-place mutation, middle deletion, reordering, splicing, and
genesis tampering; tail truncation or rewriting the entire chain is detectable
**only** when verified against an externally held head anchor. Remote-facing
receipts MUST project public data only and MUST NOT carry raw host secret state.

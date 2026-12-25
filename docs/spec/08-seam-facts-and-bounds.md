---
title: "8. Seam facts, structural bounds, and authority diffs"
description: "Observable laws for Handoff structural bounds, fail-closed footprints, closed-object output compatibility, authority diffs, and zero-payload seam facts."
---

# 8. Seam facts, structural bounds, and authority diffs

**Status:** Current and normative.

## Structural bounds at Handoff

Handoff is the only layer that accepts untrusted serialized invocation and
response data. Transport policy MUST NOT enter canonical Program or contract
identity: canonical JSON normalization (`normalizeJson`) remains iterative and
stack-safe without enforcing transport size caps, while Handoff admission
enforces explicit structural bounds (`HandoffLimits`) before invoking canonical
normalization or schema validation.

The version 1 `HandoffLimits` fields MUST all be positive safe integers, with
cross-language defaults:

- `maxPayloadBytes`: `262144` (256 KiB UTF-8 wire limit)
- `maxJsonDepth`: `32`
- `maxContainerEntries`: `1000`
- `maxStringLength`: `65536` (UTF-16 code units in TypeScript / Unicode scalar or UTF-8 bounded length in Rust; wire UTF-8 bytes are additionally bounded by `maxPayloadBytes`)
- `maxTotalNodes`: `10000`

`HandoffLimits` MUST remain pure structural data; wall-clock timeouts and
concurrency caps belong to the host and its adapters, not to portable Handoff
limits.

Wire adapters SHOULD apply raw byte-length rejection (`guardRawWireBytes`)
before `JSON.parse`: for JavaScript strings, `raw.length > maxPayloadBytes` is
a sound fast reject because every UTF-16 code unit encodes to at least one
UTF-8 byte; strings at or below that length are checked for exact UTF-8 byte
length. Negative zero (`-0`) normalizes to `0` during portable JSON accounting
and canonicalization.

## Fail-closed scoped footprints

Footprints use `:` as the hierarchy delimiter: a coarser prefix (such as
`"document"` or `"planet"`) subsumes scoped descendants (`"document:1"`,
`"planet:cell:alpha"`), while sibling scopes remain disjoint. Every
`{input.path}` placeholder in a declared `reads` or `changes` footprint
template MUST reference a required scalar (`string`, `integer`, `number`, or
`boolean`) property in the interaction's `inputSchema`. Compilation MUST reject
templates whose placeholders point to missing, optional, nullable, or
non-scalar properties.

At runtime, footprint resolution (`resolveFootprints`) MUST fail closed with an
error when any placeholder cannot be resolved to a non-empty scalar value; it
MUST NOT fall back to a coarser global prefix. A host that intends wide scope
MUST declare that prefix explicitly alongside any scoped template.

## Closed-object output compatibility and authority diffs

When checking directional compatibility (`contractCompatibility`) for a closed
output object (`additionalProperties: false`), an offered schema MUST NOT add
extra required or optional properties that the expected schema forbids.

Static evolution classification (`classifyContractDiff` and
`classifyProjectionDiff`) is an exhaustive, per-dimension evidence report over
`modes`, `input`, `output`, `error`, `reads`, `changes`, and `traits`. It
covers **declared resource and contract authority** only (not host-internal
epistemic or guard side channels). Adding a brand-new interaction to a
Projection (`[] -> ["direct"]`) classifies as `"widened"`, while adding
`"direct"` mode to an already-projected controlled interaction
(`["request"] -> ["request", "direct"]` or `["request"] -> ["direct"]`)
classifies as `"mode-escalated"`. It MUST:

1. keep `verdict` (`"unchanged"`, `"narrowed"`, `"breaking"`, `"indeterminate"`, `"widened"`, `"footprint-expanded"`, `"mode-escalated"`) orthogonal to `callerBreaking: boolean`;
2. classify every dimension independently without short-circuiting mixed edits;
3. emit typed `IndeterminateReason` codes (`"pattern-changed"`, `"not-schema-changed"`, `"combinator-changed"`, `"range-shifted"`, `"template-swapped"`) whenever static monotonicity cannot be proved; and
4. never emit host approval policy flags (such as `requiresHumanReview`): the host owns approval decisions.

## Zero-payload seam facts and audit separation

A host MAY attach a synchronous, non-blocking `SeamTap` and/or an awaited
`AuditSink` to a Binding:

- **`SeamTap`** receives a zero-payload `SeamFact` only and MUST NOT receive
  raw inputs, outputs, declared-error details, denial reasons, or live host
  `context`. Thrown errors or full ring buffers MUST NOT alter invocation
  truth or stall dispatch.
- **`AuditSink`** receives both `SeamFact` and the live host `context`. Its
  default filter is `"all"` so successful declared reads are not silently
  omitted; hosts MAY opt into `"consequential"` (`declaredEffectClass !== "read-only" || outcome.kind !== "returned"`). Audit failure MUST NOT alter invocation certainty or trigger retry, and MUST be surfaced to the host via an explicit error hook.

Every `SeamFact` is a discriminated union of `Invoked` and `SeamMiss`
(`"unknown-interaction"`, `"disallowed-mode"`, `"stale-binding"`, `"revoked"`),
with a discriminated `SeamOutcome` (`Returned`, `Proposed`,
`DeclaredError { code }`, `Denied { code, stage }`, `Fault { cause, invalidInput? }`).
`DeclaredEffectClass` (`"read-only"`, `"direct-mutation"`,
`"controlled-request"`) reflects declared contract traits only and makes no
claim about unobserved handler side effects.

When projecting schema validation failures onto `SeamFact`, unknown or dynamic
object keys (`additionalProperties`, `propertyNames`, `b.record`) MUST be
replaced with `.<additional>`, array indices MUST be collapsed to `[*]`, and
rules MUST be closed enum tokens. Precise unredacted paths remain available to
the host outside zero-payload telemetry.

`trustTier` MUST be stamped by the host at bind time onto the immutable binding
identity header and MUST NOT be caller-supplied.

### Conversion to portable observation v1

`toInvocationObservation(fact, correlation?)` converts an `Invoked` `SeamFact`
to a version 1 `InvocationObservation` by stripping non-portable fields
(`elapsedNs`, `wireInputBytes`, `wireOutputBytes`, `trustTier`, `callerName`,
`declaredEffectClass`, `denial.stage`, `invalidInput`). Converting a `SeamMiss`
MUST fail explicitly (returning an error rather than silently dropping).

## Completeness-bounded telemetry debt reports

External telemetry aggregators (such as `@foxworth/boundary/telemetry` and
`boundary::telemetry`) operate strictly outside the enforcement kernel. Every
portable `BoundaryDebtReport` (version 1) MUST carry explicit completeness
counts (`observed`, `dropped`, `evicted`, `overflowed`) and raw guardrail
counts (`unknownCertaintyCount`, `realizationFaultCount`,
`authorityWideningCount`, `contractChurnCount`) rather than a composite health
score. Ring-buffer and aggregator drops MUST be isolated per trust tier so
untrusted overflows cannot poison trusted cohort completeness (`quarantinedDropped`
is tracked separately from included-tier `dropped`). Whenever `dropped > 0`,
`evicted > 0`, or `overflowed > 0` for the included tiers, unused-surface
findings MUST downgrade to `"indeterminate-under-lag"` and withhold narrowing
candidates.

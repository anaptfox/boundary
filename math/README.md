# Boundary math

When a host commits a write and the reply disappears, what can the caller
safely conclude? [BoundaryExploration](BoundaryExploration.lean) models two
histories consistent with a lost reply. Neither completion nor failure follows.
The [TypeScript test](../tests/typescript/handoff-response-laws.test.ts#L150)
executes the host and drops the response. The [Rust test](../crates/boundary/tests/handoff_v1.rs#L438)
uses a failing transport. Both callers report unknown. The proofs explain this
choice. The tests exercise implementations. Safe retry needs additional evidence.

## Seven-phase semantic spike

Before the spike, 102 theorems compiled with World Math, and Lean consumed
no SDK conformance fixtures. The spike adds 22 theorems and checks selected
fields in five shared fixtures. These counts describe this experiment only.

| Area | Checked connection | Limit |
| --- | --- | --- |
| [Certainty](Certainty.lean) | Two modes × ten fault causes × four certainties. TypeScript checks the predicate and Rust decodes an outcome. | Current vocabulary only. |
| [Handoff](Handoff.lean) | Seven identity mutations discard the candidate evidence. Both callers report unknown after one dispatch. | Lean models normalized pins. The SDKs validate real responses. |
| [Recovery](Recovery.lean) | Completed replay and a lost effect response both end with one apply call. | One stable key, authorized atomic transitions, durable terminal records and trustworthy reconciliation. |
| [Authority](Authority.lean) | Four parent-first admission cases. Child runs refine parent runs when inherited guards hold. | The host must actually sample revocation after awaiting admission. |
| [Plans](Plans.lean) | Two valid schedules checked for coverage, ordering and conflicts. Independent actions commute under explicit locality and frame assumptions. | Flat resource keys only. Lean does not reproduce canonical sorting, digesting or scope expansion. |
| [Resolution](Recovery.lean) | Read-only polling can resolve a previously applied effect almost surely without a guaranteed deadline. | A supplied example distribution, independent of SDK timings. |
| [World Math](WorldProbability.lean) | Agreement of reachable transcript weights transfers deadline probabilities with common scaling, and finite solvability with positive scales. | Fixed request, binary responses and a matching first-hit law. |

[The registry](laws.json) separates the five SDK groups from the two theory
groups. [Audit](Audit.lean) checks theorem names, owning modules and transitive
axioms against propext, Quot.sound and Classical.choice. The [runner](conformance.mjs)
checks file references and runs the selected SDK suites. File references
cannot establish that prose and proofs mean the same thing. Review changes to
the specification, model and fixtures together. A passing sample does not
establish implementation refinement over all inputs.

## From observations to actions

1. A robust choice works in every state still possible. A restriction can
   preserve safety while preventing all progress.
2. [InformationPlanning](InformationPlanning.lean) asks whether one finite
   plan works across those states. Its repair example needs a diagnostic
   that distinguishes faults. [Connections](Connections.lean) proves that
   a safe action is a robust choice and remains safe after narrowing the
   possibilities to an observation branch.
3. [WorldMath](WorldMath.lean) imports World Math's Interfaces.Signaling.
   For a fixed truthful Boolean observation, winning the signaling game is
   equivalent to choosing a safe action on each branch. The worlds are
   listed, both replies must be in the action list, and a Boolean checker
   must exactly represent the safety predicate. This covers one decision.
   Permission to inspect and eventual goal attainment are separate obligations.

## When can retries guarantee completion?

[RetryPlanning](RetryPlanning.lean) turns a [first-hit law](ProbabilisticPlanning.lean)
into an information planning problem. A pending state counts misses. An attempt
can complete or miss again whenever that outcome has positive mass. Inspection
reports completion truthfully. Once complete, further attempts do nothing.

`retry_solvable_iff` proves that a finite plan wins on every possible branch
exactly when the probability of still waiting reaches zero at some finite step.
A deadline gives a fixed-length plan. Without one, a pending state remains
possible after every attempt and on the pending branch of every inspection.

[WorldProbability](WorldProbability.lean) imports World Math's
`Interfaces.ProbabilisticWorlds`. For a fixed request and binary replies,
`Encoding` requires positive per-turn scales that normalize the two weights
along the all-miss history and reproduce the law's survival recurrence.
The proofs recover survival and first-hit probabilities from transcript
weights multiplied by the accumulated scales. Consequently
`retry_iff_zero_weight` characterizes a winning plan by an all-miss transcript
of zero weight at some finite depth.

For a fair trial, both weights are one and the scale is one half. After ten
attempts the chance of still waiting is 1/1024. Eventual success has probability
one, yet no finite plan guarantees it. This model assumes harmless attempts
after completion. It gives no permission to replay a real write after a lost
reply. [ProbabilityProbe](ProbabilityProbe.lean) checks arithmetic API availability.

## Reproduce

Run `just math-conformance` for the standalone proofs and focused TypeScript
and Rust tests. Run `just semantics` for those checks plus the sibling World Math
source. Both commands use the repository's normal SDK toolchains and Lean.
They are opt-in so SDK builds remain independent of Lean and World Math.

For proofs and fixture comparisons alone, run `just math` from the repository root with Lean 4.36.0 through elan.
Run `just math-worlds` to also compile the sibling World Math signaling and transcript
sources and check both correspondences. Supply a different checkout with
`just math-worlds /path/to/math-of-worlds`. The comparison uses the source
on disk (tested with Signaling.lean from 48a7629b and
ProbabilisticWorlds.lean from 99b45bfb). Compiled objects live
in a temporary directory. Both checks are opt-in and print theorem dependencies.

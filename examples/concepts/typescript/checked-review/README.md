# Checked shortlist review

Run from the Boundary repository root.

```sh
pnpm exec tsx examples/concepts/typescript/checked-review/run.ts
```

The assistant requests a studio shortlist with **Opening shot** and **Sound mix**. Its live binding exposes the request and a read-only receipt lookup. A separate reviewer binding accepts the original proposal ID and digest. Local and injected Handoff proposal calls share one requester binding and one host policy.

The demo drops the approval reply after the host executes the original approved proposal. The caller sees `unknown`. A scoped read finds the exact receipt and confirms one SQLite write. Call `runCheckedReview({ receiptVisible: false })` to see the caller remain at `unknown` when that evidence is withheld. Host-local observation keeps the call correlation and diagnostics separate from the caller result.

`host.ts` wires the bindings, checked Handoff, and Control capabilities. `shortlist.ts` owns the revision check, execution lease check, and effect record in one SQLite transaction. The fixture supplies the authenticated requester and reviewer. An application supplies its own identities and review interface. The in-memory SQLite database and injected transport exercise the steps locally. The [durable Control example](../control-durable/README.md) covers process restart separately.

```sh
pnpm test tests/typescript/checked-review.test.ts
```

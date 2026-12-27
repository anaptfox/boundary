import { describe, expect, it } from "vitest";
import { check, compare } from "@foxworth/boundary/devtools";
import { verifyDirectBinding } from "@foxworth/boundary/testing";
import { current, folioFixture } from "../../examples/apps/typescript/document-workspace/dev/fixture";
import { editor, visibleSave } from "../../examples/apps/typescript/document-workspace/dev/behaviors";
import { folioReport } from "../../examples/apps/typescript/document-workspace/dev/report";

describe("Folio DevTools with disposable documents and publication journals", () => {
  it("detects a stale body even when shapes, acknowledgments, titles and revisions agree", async () => {
    const report = await folioReport();
    const { generated, comparison, discovery, repeatedConflicts, review } = report;
    expect(generated.current).toEqual(generated.candidate);
    expect(generated.current).toEqual({
      ok: true, checkedInteractions: 3, validCasesRun: 4, invalidCasesRun: 12,
      returned: 3, denied: 1, declaredErrors: 0, skippedRequests: ["documents.publish"],
    });
    expect(discovery.readbacks).toEqual([{
      after: { caller: "editor", interaction: "documents.save" },
      read: { caller: "reader", interaction: "documents.get" },
      shared: ["documents"], observed: false,
    }]);
    expect(repeatedConflicts.debt.findings).toMatchObject([{
      kind: "retry-thrash", interactionId: "documents.save", errorCode: "conflict", maxConsecutive: 3,
    }]);
    const { before, after } = comparison;
    expect(comparison.verdict).toBe("regression");
    expect(before.verdict).toBe("pass");
    expect(after.verdict).toBe("fail");
    expect(after.evidence.actual).toEqual({ acknowledged: true, nextRevision: true, sameTitle: true, sameBody: false });
    expect(before.trace.programs).toEqual(after.trace.programs);
    expect(before.trace.installationDigest).not.toBe(after.trace.installationDigest);
    for (const trace of [before.trace, after.trace]) {
      expect(trace.readbacks).toMatchObject([{ observed: true }]);
      expect(trace.calls.map(c => c.outcome)).toEqual(["returned", "returned", "returned"]);
      expect(trace.debt.findings).toEqual([]);
    }
    expect(review.trace.calls.map(c => c.outcome)).toEqual(["returned", "proposed", "returned"]);
    expect(review.trace.readbacks).toEqual([]);
    expect(review.verdict).toBe("pass");
    expect(review.evidence.actual).toEqual({ pending: true, published: false });
    expect(JSON.stringify(report)).not.toMatch(/Revision probe|Changed paragraph|Launch brief|doc-1|alice|bob|boundary_demo_session/);
  });

  it("uses admission on actual bindings and skips request-only interactions", async () => {
    const fixture = await current(() => {});
    try {
      const { binding, readBinding } = fixture.subject;
      const session = { ...editor, canEdit: false };
      const result = await verifyDirectBinding(binding, session);
      expect(result).toMatchObject({ returned: 2, denied: 2, skippedRequests: ["documents.publish"] });
      expect((await verifyDirectBinding(readBinding, session)).checkedInteractions).toBe(2);
      const reader = readBinding.connect().direct;
      expect((await reader.get({ id: "doc-1" }, session)).revision).toBe(1);
      expect((await reader.publicationStatus({ id: "doc-1" }, session)).proposals).toEqual([]);
      await binding.connect().direct.save({ id: "doc-1", title: "First", body: "Changed", expectedRevision: 1 }, editor);
      expect(await verifyDirectBinding(binding, editor)).toMatchObject({ ok: true, declaredErrors: 1, denied: 1 });
    } finally {
      await fixture.dispose?.();
    }
  });

  it("isolates concurrent stores and accepts a replacement that actually persists the edit", async () => {
    const replacement = folioFixture({ id: "folio:save:fixed", wrap: store => store });
    const [left, right] = await Promise.all([check(current, visibleSave), compare(current, replacement, visibleSave)]);
    expect(left.verdict).toBe("pass");
    expect(right.verdict).toBe("pass");
    expect(right.after.trace.installationDigest).not.toEqual(left.trace.installationDigest);
  });
});

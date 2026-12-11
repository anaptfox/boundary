import { describe, expect, it } from "vitest";
import { createCheckedReview } from "../../examples/concepts/typescript/checked-review/host.ts";
import { runCheckedReview } from "../../examples/concepts/typescript/checked-review/run.ts";

const input = { workspace: "studio", expectedRevision: 0, titles: ["Opening shot", "Sound mix"] } as const;

describe("checked shortlist review", () => {
  it.each(["local", "handoff"] as const)("recovers a lost approval reply after a %s proposal with one write", async (requestPath) => {
    await expect(runCheckedReview({ requestPath })).resolves.toEqual({
      available: ["studio.shortlist.propose", "studio.shortlist.receipt"],
      preview: { revision: 1, titles: input.titles },
      writesBeforeApproval: 0,
      delivery: { status: "unknown", phase: "transport" },
      receiptLookup: "matched",
      finalStatus: "saved",
      writes: 1,
      approvalSends: 1,
    });
  });

  it("keeps an invalid reply uncertain without a visible receipt", async () => {
    await expect(runCheckedReview({ approvalReply: "invalid", receiptVisible: false })).resolves.toMatchObject({
      delivery: { status: "unknown", phase: "response" },
      receiptLookup: "missing",
      finalStatus: "unknown",
      writes: 1,
      approvalSends: 1,
    });
  });

  it("exposes the selected modes, and refuses wrong-mode, ungranted and revoked calls", async () => {
    const host = await createCheckedReview();
    try {
      const manifest = await host.requestClient.inspect();
      expect(manifest.interactions.map(({ interactionId, mode }) => [interactionId, mode])).toEqual([
        ["studio.shortlist.propose", "request"],
        ["studio.shortlist.receipt", "direct"],
      ]);
      await expect(host.requestClient.callRaw("studio.shortlist.propose", input))
        .rejects.toMatchObject({ code: "INTERACTION_NOT_EXPOSED" });
      await expect(host.requestClient.callRaw("studio.shortlist.approve"))
        .rejects.toMatchObject({ code: "INTERACTION_NOT_EXPOSED" });
      await expect(host.requestClient.requestRaw("studio.shortlist.propose", { ...input, workspace: "archive" }))
        .rejects.toMatchObject({ certainty: "not-started" });

      host.revokeRequester();
      await expect(host.request(input, "handoff"))
        .rejects.toMatchObject({ certainty: "not-started", cause: "revoked" });
      expect(host.readShortlist()).toEqual({ revision: 0, titles: [] });
    } finally {
      host.close();
    }
  });

  it("requires the original proposal digest and only reads that proposal's receipt", async () => {
    const host = await createCheckedReview();
    try {
      const proposal = await host.request(input, "handoff");
      const original = { id: proposal.id, proposalDigest: proposal.proposalDigest };
      const mismatched = { ...original, proposalDigest: `sha256:${"0".repeat(64)}` };
      await expect(host.approve(mismatched)).resolves.toEqual({ status: "not-applied" });
      await expect(host.readReceipt(original)).resolves.toBeNull();
      expect(host.readShortlist()).toEqual({ revision: 0, titles: [] });

      await expect(host.approve(original)).resolves.toEqual({ status: "completed" });
      await expect(host.readReceipt(mismatched)).resolves.toBeNull();
      await expect(host.readReceipt(original)).resolves.toMatchObject({
        proposalDigest: original.proposalDigest,
        saved: { revision: 1, titles: input.titles },
      });
      expect(host.readShortlist()).toEqual({ revision: 1, titles: input.titles });
    } finally {
      host.close();
    }
  });

  it("refuses an approval based on an earlier shortlist revision", async () => {
    const host = await createCheckedReview();
    try {
      const first = await host.request(input, "local");
      const stale = await host.request({ ...input, titles: ["Different shortlist"] }, "handoff");
      await expect(host.approve({ id: first.id, proposalDigest: first.proposalDigest })).resolves.toEqual({ status: "completed" });
      await expect(host.approve({ id: stale.id, proposalDigest: stale.proposalDigest })).resolves.toEqual({ status: "not-applied" });
      await expect(host.readReceipt({ id: stale.id, proposalDigest: stale.proposalDigest })).resolves.toBeNull();
      expect(host.readShortlist()).toEqual({ revision: 1, titles: input.titles });
    } finally {
      host.close();
    }
  });

  it("keeps correlated host evidence distinct from the caller's unknown reply", async () => {
    const host = await createCheckedReview({ approvalReply: "lost" });
    try {
      const proposal = await host.request(input, "handoff");
      await expect(host.approve({ id: proposal.id, proposalDigest: proposal.proposalDigest }))
        .resolves.toEqual({ status: "unknown", phase: "transport" });
      expect(host.observations()).toEqual([
        expect.objectContaining({ event: expect.objectContaining({
          interactionId: "studio.shortlist.propose", certainty: "not-started", resultKind: "proposed", correlation: { callId: "request" },
        }) }),
        expect.objectContaining({ event: expect.objectContaining({
          interactionId: "studio.shortlist.approve", certainty: "completed", resultKind: "returned", correlation: { callId: "review" },
        }) }),
      ]);
      expect(host.approvalSends()).toBe(1);
      expect(host.writeCount()).toBe(1);
    } finally {
      host.close();
    }
  });

  it("keeps a stale plan diagnostic on the host and returns a safe fault to the caller", async () => {
    const host = await createCheckedReview();
    try {
      await expect(host.request({ ...input, expectedRevision: 5 }, "handoff")).rejects.toMatchObject({
        code: "REMOTE_EXECUTION_FAILED", certainty: "not-started", cause: "request-failed",
        message: expect.not.stringContaining("reviewed revision changed"),
      });
      const [observation] = host.observations();
      expect(observation?.event).toMatchObject({
        certainty: "not-started", resultKind: "fault", correlation: { callId: "request" },
      });
      expect(observation?.detail?.fault?.diagnostic).toMatchObject({
        message: expect.stringContaining("reviewed revision changed"),
      });
      expect(host.writeCount()).toBe(0);
    } finally {
      host.close();
    }
  });
});

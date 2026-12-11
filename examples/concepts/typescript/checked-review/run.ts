import { pathToFileURL } from "node:url";
import { createCheckedReview, type ApprovalReply } from "./host.ts";

/** Run the same reviewed effect with a local or Handoff proposal caller. */
export async function runCheckedReview(options: {
  readonly requestPath?: "local" | "handoff";
  readonly approvalReply?: ApprovalReply;
  readonly receiptVisible?: boolean;
} = {}) {
  const host = await createCheckedReview({
    ...options,
    approvalReply: options.approvalReply ?? "lost",
  });
  try {
    const manifest = await host.requestClient.inspect();
    const proposal = await host.request({
      workspace: "studio",
      expectedRevision: host.readShortlist().revision,
      titles: ["Opening shot", "Sound mix"],
    }, options.requestPath ?? "handoff");
    const reference = { id: proposal.id, proposalDigest: proposal.proposalDigest };
    const writesBeforeApproval = host.writeCount();

    // The only path to execution follows the fixture reviewer's explicit choice.
    const delivery = await host.approve(reference);
    const receipt = await host.readReceipt(reference);
    const finalStatus = receipt ? "saved" : delivery.status === "not-applied" ? "not-applied" : "unknown";

    return {
      available: manifest.interactions.map((interaction) => interaction.interactionId),
      preview: proposal.preview,
      writesBeforeApproval,
      delivery,
      receiptLookup: receipt ? "matched" : "missing",
      finalStatus,
      writes: host.writeCount(),
      approvalSends: host.approvalSends(),
    };
  } finally {
    host.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await runCheckedReview(), null, 2));
}

import { cloneJson, hashJson, normalizeJson, type Sha256Digest } from "@foxworth/boundary/program";
import { createRequestId } from "./envelopes";
import {
  count,
  nonempty,
  routeId,
  type RemoteDecisionReceipt,
  type RemoteProposal,
  type RemoteProposalInput,
  type RemoteProposalStatus,
} from "./remote-door-protocol";

export type ProposalRecord = {
  proposal: RemoteProposal;
  status: "pending" | "revoked" | "expired";
  revocationReason?: string;
  decisionReceipt?: RemoteDecisionReceipt;
};

export function proposalStatus(record: ProposalRecord, now: () => string): RemoteProposalStatus {
  if (record.decisionReceipt) {
    return record.decisionReceipt.delivery === "committed" ? "decision-recorded" : "decision-unknown";
  }
  if (record.status === "pending" && record.proposal.expiresAt &&
      !(Date.parse(now()) < Date.parse(record.proposal.expiresAt))) {
    record.status = "expired";
  }
  return record.status;
}

export function buildProposal(input: RemoteProposalInput, bindingDigest: Sha256Digest): RemoteProposal {
  const proposalId = input.proposalId ?? createRequestId("proposal");
  const { scope, action, summary, expiresAt, revision } = input;
  if (!routeId(proposalId) || !nonempty(scope) || !nonempty(action) ||
      input.allowedPrincipals.length === 0 || !Array.from(input.allowedPrincipals).every(nonempty) ||
      (expiresAt !== undefined && !Number.isFinite(Date.parse(expiresAt))) ||
      (revision !== undefined && !count(revision))) {
    throw new TypeError("Remote proposal requires a valid ID, scope, action, and allowed principals.");
  }
  const preview = normalizeJson(input.preview);
  const metadata = input.metadata === undefined ? undefined : cloneJson(input.metadata);
  const allowedPrincipals = Object.freeze([...input.allowedPrincipals].sort());
  const proposalDigest = hashJson("boundary.harness.remote-proposal/v1", {
    proposalId, bindingDigest, scope, action, summary, preview, allowedPrincipals,
    revision: revision ?? null,
    expiresAt: expiresAt ?? null,
    metadata: metadata ?? null,
  });
  const proposal: RemoteProposal = Object.freeze({
    proposalId, bindingDigest, scope, action, summary, preview, allowedPrincipals, proposalDigest,
    ...(revision === undefined ? {} : { revision }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(metadata === undefined ? {} : { metadata }),
  });
  return proposal;
}

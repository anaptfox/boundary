// The remote door's wire contract, shared by the door and its client.
import type { JsonObject, JsonValue, Sha256Digest } from "@foxworth/boundary/program";
import { normalizeBasePath } from "./capabilities";
import type { HarnessEvent, HarnessLagEvent } from "./events";

export type RemoteDisplayEvent = Readonly<{
  scope: string;
  viewId: string;
  kind: "snapshot" | "delta" | "clear" | "notice";
  payload: JsonValue;
  revision?: number;
}>;

export type RemoteEventPage = Readonly<{
  epoch: string;
  revision: number;
  cursor: string;
  lagged?: HarnessLagEvent;
  events: readonly HarnessEvent[];
}>;

export type RemoteProposalInput = Readonly<{
  proposalId?: string;
  scope: string;
  action: string;
  summary: string;
  preview: JsonValue;
  allowedPrincipals: readonly string[];
  expiresAt?: string;
  revision?: number;
  metadata?: JsonObject;
}>;

export type RemoteProposal = Readonly<RemoteProposalInput & {
  proposalId: string;
  bindingDigest: Sha256Digest;
  proposalDigest: Sha256Digest;
}>;

export type RemoteProposalStatus =
  | "pending"
  | "decision-unknown"
  | "decision-recorded"
  | "revoked"
  | "expired";
export type RemoteDecision = "approve" | "reject";

export type RemoteDecisionInput = Readonly<{
  proposalDigest: Sha256Digest;
  decision: RemoteDecision;
  requestId?: string;
  reason?: string;
}>;

export type RemoteDecisionReceipt = Readonly<{
  proposalId: string;
  proposalDigest: Sha256Digest;
  decision: RemoteDecision;
  principalId: string;
  requestId: string;
  decidedAt: string;
  /** Decision record returned by the application's Control journal hook. */
  controlRecord?: JsonValue;
  /** This describes recording the decision, never whether its effect was applied. */
  delivery: "committed" | "unknown";
  reason?: string;
}>;

export type RemoteProposalInspection = Readonly<{
  proposal: RemoteProposal;
  status: RemoteProposalStatus;
  decisionReceipt?: RemoteDecisionReceipt;
  /** Application-owned Control status; Harness does not infer effect completion. */
  controlStatus?: JsonValue;
  revocationReason?: string;
}>;

export type CoarsePresenceState = "idle" | "active" | "awaiting_approval" | "busy" | "offline";
export type CoarsePresenceSnapshot = Readonly<{
  state: CoarsePresenceState;
  scope?: string;
  pendingApprovals?: number;
  activeCount?: number;
}>;

export type RemoteCaptureInput = Readonly<{
  captureId: string;
  scope: string;
  capturedAt: string;
  payload: JsonValue;
  payloadDigest?: Sha256Digest;
  expectedBindingDigest?: Sha256Digest;
  requestId?: string;
}>;

export type RemoteCapture = Readonly<RemoteCaptureInput & { payloadDigest: Sha256Digest }>;

export type RemoteCaptureReceipt = Readonly<{
  captureId: string;
  scope: string;
  payloadDigest: Sha256Digest;
  receivedAt: string;
  receiptDigest: Sha256Digest;
  result?: JsonValue;
  deduplicated: boolean;
}>;

export function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function routeId(value: unknown): value is string {
  return nonempty(value) && value !== "." && value !== "..";
}

export function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function remotePath(path?: string): string {
  const normalized = normalizeBasePath(path ?? "/remote");
  if (!normalized || new URL(`http://harness.local${normalized}`).pathname !== normalized) {
    throw new TypeError("Remote door basePath must be a non-root URL path.");
  }
  return normalized;
}

export function isDecisionReceipt(
  value: unknown,
  expectedProposalId: string,
  expectedProposalDigest: Sha256Digest,
  expectedDecision: RemoteDecision,
): value is RemoteDecisionReceipt {
  return (
    object(value) &&
    value.proposalId === expectedProposalId &&
    value.proposalDigest === expectedProposalDigest &&
    value.decision === expectedDecision &&
    nonempty(value.principalId) &&
    nonempty(value.requestId) &&
    nonempty(value.decidedAt) &&
    value.delivery === "committed"
  );
}

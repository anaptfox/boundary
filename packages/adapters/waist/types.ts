import type {
  InvocationCertainty,
  JsonValue,
  ProjectionBindingManifest,
} from "@foxworth/boundary/program";
import type {
  HandoffDispatcher,
  HandoffInvocation,
  HandoffOutcome,
  HandoffRejection,
  HandoffResult,
} from "@foxworth/boundary/handoff";

export type WaistPeerKey = string;

export type WaistClaimLike = Readonly<{
  capId: string;
  issuer: WaistPeerKey;
  subject: WaistPeerKey;
  bindingDigest: string;
  expiresAt: number;
  scope: readonly string[];
}>;

export type BoundaryWaistPayload =
  | Readonly<{
      op: "boundary.manifest/v1";
      ifNoneMatch?: string;
    }>
  | Readonly<{
      op: "boundary.invoke/v1";
      invocation: HandoffInvocation | JsonValue;
    }>;

export interface WaistPacket<Payload = BoundaryWaistPayload> {
  readonly v: 1;
  readonly id: string;
  readonly from: WaistPeerKey;
  readonly to: WaistPeerKey;
  readonly cap: WaistClaimLike | null;
  readonly kind: "invoke" | "receipt";
  readonly bindingDigest?: string;
  readonly payload: Payload;
}

export type WaistReceiptStatus =
  | HandoffResult["kind"]
  | "manifest"
  | "not-modified"
  | "rejected"
  | "transport-failure";

/**
 * Transport-neutral Waist receipt carrying exact 4-state `certainty`.
 * When `outcome` is present, `outcome.result` (including `HandoffResult.kind`)
 * is preserved completely untouched.
 */
export interface WaistReceipt {
  readonly v: 1;
  readonly packetId: string;
  readonly certainty: InvocationCertainty;
  readonly status: WaistReceiptStatus;
  readonly bindingDigest?: string;
  readonly outcome?: HandoffOutcome;
  readonly rejection?: HandoffRejection;
  readonly manifest?: ProjectionBindingManifest;
  readonly etag?: string;
  readonly reason?: string | null;
}

export interface WaistCourier {
  readonly name: string;
  send(
    packet: WaistPacket<BoundaryWaistPayload>,
    options?: Readonly<{ signal?: AbortSignal }>,
  ): Promise<WaistReceipt>;
  close?(): void;
}

export type WaistVerificationResult =
  | boolean
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; code?: string; reason?: string }>;

export type ExposeBoundaryOnWaistOptions<Context> = Readonly<{
  context(packet: WaistPacket): Context | Promise<Context>;
  verifyPacket?: (
    packet: WaistPacket,
  ) => WaistVerificationResult | Promise<WaistVerificationResult>;
  verifyChain?: (
    packet: WaistPacket,
  ) => WaistVerificationResult | Promise<WaistVerificationResult>;
  hasActiveRoot?: (
    packet: WaistPacket,
  ) => WaistVerificationResult | Promise<WaistVerificationResult>;
  requireClaim?: boolean;
  dispatcher?: HandoffDispatcher<Context>;
}>;

export interface WaistBoundaryEndpoint {
  readonly dispatcher: HandoffDispatcher<any>;
  inspect(): Promise<ProjectionBindingManifest>;
  receive(packet: WaistPacket): Promise<WaistReceipt>;
}

export type CreateBoundaryWaistTransportOptions = Readonly<{
  from?: WaistPeerKey;
  nextPacketId?: () => string;
  onReceipt?: (receipt: WaistReceipt) => void;
}>;

export const VALID_WAIST_CERTAINTIES: ReadonlySet<InvocationCertainty> = new Set([
  "not-started",
  "not-completed",
  "completed",
  "unknown",
]);

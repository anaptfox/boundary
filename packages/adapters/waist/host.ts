import type { ProjectionBindingManifest } from "@foxworth/boundary/program";
import {
  AdapterError,
  createHandoffDispatcher,
  isConflictRejectionCode,
  type HandoffOutcome,
  type HandoffRejection,
  type HandoffTarget,
} from "@foxworth/boundary/handoff";
import type {
  ExposeBoundaryOnWaistOptions,
  WaistBoundaryEndpoint,
  WaistPacket,
  WaistReceipt,
  WaistVerificationResult,
} from "./types";

function invalidPacketReceipt(
  packetId: string,
  code: string,
  path: string,
): WaistReceipt {
  const rejection: HandoffRejection = Object.freeze({
    kind: "protocol" as const,
    certainty: "not-started" as const,
    code,
    path,
    isConflict: isConflictRejectionCode(code),
    message: "The version 1 Handoff invocation was rejected.",
  });
  return Object.freeze({
    v: 1 as const,
    packetId,
    certainty: "not-started" as const,
    status: "rejected" as const,
    rejection,
    reason: code,
  });
}

function internalNotStartedReceipt(packetId: string): WaistReceipt {
  return Object.freeze({
    v: 1 as const,
    packetId,
    certainty: "not-started" as const,
    status: "rejected" as const,
    rejection: Object.freeze({
      kind: "internal" as const,
      certainty: "not-started" as const,
      code: "REMOTE_EXECUTION_FAILED" as const,
      message: "The interaction could not be completed.",
    }),
    reason: "REMOTE_EXECUTION_FAILED",
  });
}

async function runVerificationHook(
  packetId: string,
  path: string,
  hook:
    | ((
        packet: WaistPacket,
      ) => WaistVerificationResult | Promise<WaistVerificationResult>)
    | undefined,
  packet: WaistPacket,
): Promise<WaistReceipt | undefined> {
  if (hook === undefined) return undefined;
  let result: WaistVerificationResult;
  try {
    result = await hook(packet);
  } catch {
    return internalNotStartedReceipt(packetId);
  }
  if (
    result === true ||
    (typeof result === "object" && result !== null && result.ok === true)
  ) {
    return undefined;
  }
  const code =
    typeof result === "object" &&
    result !== null &&
    typeof result.code === "string"
      ? result.code
      : "INVALID_REQUEST";
  return invalidPacketReceipt(packetId, code, path);
}

function outcomeReason(outcome: HandoffOutcome): string | null {
  const result = outcome.result;
  if (result.kind === "declared-error" || result.kind === "denied") {
    return result.code;
  }
  if (result.kind === "fault") {
    return result.cause;
  }
  return null;
}

/**
 * Expose a Boundary `ProjectionBinding` or `BindingSlot` as a Waist endpoint.
 */
export function exposeBoundaryOnWaist<Context>(
  bindingOrSlot: HandoffTarget,
  options: ExposeBoundaryOnWaistOptions<Context>,
): WaistBoundaryEndpoint {
  if (!options || typeof options.context !== "function") {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "exposeBoundaryOnWaist.context",
      "context must resolve one invocation-scoped host value",
    );
  }
  const dispatcher =
    options.dispatcher ?? createHandoffDispatcher<Context>(bindingOrSlot);

  async function handleManifest(
    packetId: string,
    payload: Record<string, unknown>,
  ): Promise<WaistReceipt> {
    let manifest: ProjectionBindingManifest;
    try {
      manifest = await dispatcher.inspect();
    } catch {
      return Object.freeze({
        v: 1 as const,
        packetId,
        certainty: "not-started" as const,
        status: "rejected" as const,
        rejection: Object.freeze({
          kind: "internal" as const,
          code: "REMOTE_EXECUTION_FAILED" as const,
          certainty: "not-started" as const,
          message: "The interaction could not be completed.",
        }),
        reason: "REMOTE_EXECUTION_FAILED",
      });
    }
    const etag = `"${manifest.bindingDigest}"`;
    if (
      typeof payload.ifNoneMatch === "string" &&
      payload.ifNoneMatch === etag
    ) {
      return Object.freeze({
        v: 1 as const,
        packetId,
        certainty: "not-started" as const,
        status: "not-modified" as const,
        bindingDigest: manifest.bindingDigest,
        etag,
        reason: null,
      });
    }
    return Object.freeze({
      v: 1 as const,
      packetId,
      certainty: "completed" as const,
      status: "manifest" as const,
      bindingDigest: manifest.bindingDigest,
      manifest,
      etag,
      reason: null,
    });
  }

  async function handleInvoke(
    packetId: string,
    packet: WaistPacket,
    payload: Record<string, unknown>,
  ): Promise<WaistReceipt> {
    let activeManifest: ProjectionBindingManifest;
    try {
      activeManifest = await dispatcher.inspect();
    } catch {
      return Object.freeze({
        v: 1 as const,
        packetId,
        certainty: "not-started" as const,
        status: "rejected" as const,
        rejection: Object.freeze({
          kind: "internal" as const,
          code: "REMOTE_EXECUTION_FAILED" as const,
          certainty: "not-started" as const,
          message: "The interaction could not be completed.",
        }),
        reason: "REMOTE_EXECUTION_FAILED",
      });
    }

    const invocationBindingDigest =
      payload.invocation !== null &&
      typeof payload.invocation === "object" &&
      typeof (payload.invocation as { bindingDigest?: unknown }).bindingDigest === "string"
        ? (payload.invocation as { bindingDigest: string }).bindingDigest
        : undefined;

    if (
      packet.bindingDigest !== undefined &&
      (packet.bindingDigest !== activeManifest.bindingDigest ||
        (invocationBindingDigest !== undefined &&
          packet.bindingDigest !== invocationBindingDigest))
    ) {
      return invalidPacketReceipt(
        packetId,
        "STALE_BINDING",
        "waist.packet.bindingDigest",
      );
    }
    if (packet.cap == null) {
      if (options.requireClaim) {
        return invalidPacketReceipt(packetId, "INVALID_REQUEST", "waist.cap");
      }
    } else if (typeof packet.cap !== "object") {
      return invalidPacketReceipt(packetId, "INVALID_REQUEST", "waist.cap");
    } else if (
      packet.cap.bindingDigest !== activeManifest.bindingDigest ||
      (invocationBindingDigest !== undefined &&
        packet.cap.bindingDigest !== invocationBindingDigest)
    ) {
      return invalidPacketReceipt(
        packetId,
        "STALE_BINDING",
        "waist.cap.bindingDigest",
      );
    }

    const chainError = await runVerificationHook(
      packetId,
      "waist.verifyChain",
      options.verifyChain,
      packet,
    );
    if (chainError !== undefined) return chainError;

    const rootError = await runVerificationHook(
      packetId,
      "waist.hasActiveRoot",
      options.hasActiveRoot,
      packet,
    );
    if (rootError !== undefined) return rootError;

    const result = await dispatcher.dispatch(payload.invocation, () =>
      options.context(packet),
    );
    if (result.kind === "outcome") {
      const outcome = result.outcome;
      return Object.freeze({
        v: 1 as const,
        packetId,
        certainty: outcome.certainty,
        status: outcome.result.kind,
        bindingDigest: outcome.bindingDigest,
        outcome,
        reason: outcomeReason(outcome),
      });
    }
    const rejection = result.rejection;
    return Object.freeze({
      v: 1 as const,
      packetId,
      certainty: rejection.certainty,
      status: "rejected" as const,
      rejection,
      reason: rejection.code,
    });
  }

  return Object.freeze({
    dispatcher,
    inspect: () => dispatcher.inspect(),

    async receive(packet: WaistPacket): Promise<WaistReceipt> {
      const packetId =
        packet && typeof packet.id === "string" && packet.id.length > 0
          ? packet.id
          : "unknown";

      if (
        !packet ||
        typeof packet !== "object" ||
        packet.v !== 1 ||
        packet.kind !== "invoke" ||
        !packet.payload ||
        typeof packet.payload !== "object"
      ) {
        return invalidPacketReceipt(packetId, "INVALID_REQUEST", "waist.packet");
      }

      const packetError = await runVerificationHook(
        packetId,
        "waist.packet.verify",
        options.verifyPacket,
        packet,
      );
      if (packetError !== undefined) return packetError;

      const payload = packet.payload as Record<string, unknown>;
      if (payload.op === "boundary.manifest/v1") {
        return handleManifest(packetId, payload);
      }
      if (payload.op === "boundary.invoke/v1") {
        return handleInvoke(packetId, packet, payload);
      }
      return invalidPacketReceipt(
        packetId,
        "INVALID_REQUEST",
        "waist.packet.payload.op",
      );
    },
  });
}

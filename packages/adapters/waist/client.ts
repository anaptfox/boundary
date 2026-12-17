import {
  AdapterError,
  rejectionToError,
  RemoteInvocationError,
  type HandoffInvocation,
  type HandoffOutcome,
} from "@foxworth/boundary/handoff";
import type {
  ClientInspectOptions,
  ClientInspectResult,
  ClientInvokeFraming,
  ClientTransport,
} from "@foxworth/boundary/client";
import {
  VALID_WAIST_CERTAINTIES,
  type BoundaryWaistPayload,
  type CreateBoundaryWaistTransportOptions,
  type WaistClaimLike,
  type WaistCourier,
  type WaistPacket,
  type WaistPeerKey,
  type WaistReceipt,
} from "./types";

/**
 * Adapt a `WaistCourier` + peer + capability claim into a Boundary `ClientTransport`.
 */
export function createBoundaryWaistTransport(
  courier: WaistCourier,
  peerKey: WaistPeerKey,
  claim: WaistClaimLike | null,
  options: CreateBoundaryWaistTransportOptions = {},
): ClientTransport {
  if (!courier || typeof courier.send !== "function") {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createBoundaryWaistTransport.courier",
      "courier must provide send()",
    );
  }
  if (typeof peerKey !== "string" || !peerKey.trim()) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createBoundaryWaistTransport.peerKey",
      "peerKey is required",
    );
  }
  let seq = 0;
  const nextId = options.nextPacketId ?? (() => `wpkt-${++seq}`);
  const cap = claim ?? null;
  const from = options.from ?? cap?.subject ?? "waist:client";

  function buildPacket(
    payload: BoundaryWaistPayload,
    bindingDigest?: string,
  ): WaistPacket {
    return Object.freeze({
      v: 1 as const,
      id: nextId(),
      from,
      to: peerKey,
      cap,
      kind: "invoke" as const,
      ...(bindingDigest === undefined ? {} : { bindingDigest }),
      payload,
    });
  }

  return Object.freeze({
    async inspect(
      inspectOptions?: ClientInspectOptions,
    ): Promise<ClientInspectResult> {
      const packet = buildPacket({
        op: "boundary.manifest/v1",
        ...(inspectOptions?.ifNoneMatch === undefined
          ? {}
          : { ifNoneMatch: inspectOptions.ifNoneMatch }),
      });
      const receipt = await courier.send(packet, {
        signal: inspectOptions?.signal,
      });
      options.onReceipt?.(receipt);

      if (
        !receipt ||
        receipt.v !== 1 ||
        receipt.packetId !== packet.id ||
        !VALID_WAIST_CERTAINTIES.has(receipt.certainty)
      ) {
        throw new AdapterError(
          "INVALID_RESPONSE",
          "waist.inspect",
          "invalid waist inspect receipt",
        );
      }
      if (receipt.status === "not-modified") {
        return Object.freeze({
          notModified: true as const,
          ...(receipt.etag === undefined ? {} : { etag: receipt.etag }),
        });
      }
      if (receipt.status === "manifest" && receipt.manifest !== undefined) {
        if (inspectOptions === undefined) {
          return receipt.manifest;
        }
        return Object.freeze({
          manifest: receipt.manifest,
          ...(receipt.etag === undefined ? {} : { etag: receipt.etag }),
        });
      }
      if (receipt.status === "transport-failure") {
        throw new AdapterError(
          "TRANSPORT_FAILURE",
          "waist.inspect",
          `waist courier failed: ${receipt.reason ?? "undelivered"}`,
        );
      }
      throw new AdapterError(
        "INVALID_RESPONSE",
        "waist.inspect",
        `unexpected waist inspect receipt status: ${String(receipt.status)}`,
      );
    },

    async invoke(
      invocation: HandoffInvocation,
      framing?: ClientInvokeFraming,
    ): Promise<HandoffOutcome> {
      const packet = buildPacket(
        {
          op: "boundary.invoke/v1",
          invocation,
        },
        invocation.bindingDigest,
      );
      let receipt: WaistReceipt;
      try {
        receipt = await courier.send(packet, {
          signal: framing?.signal,
        });
      } catch (cause) {
        throw new RemoteInvocationError(
          "transport",
          "waist courier send failed",
          { cause },
        );
      }
      options.onReceipt?.(receipt);

      if (
        !receipt ||
        receipt.v !== 1 ||
        receipt.packetId !== packet.id ||
        !VALID_WAIST_CERTAINTIES.has(receipt.certainty)
      ) {
        throw new RemoteInvocationError(
          "response",
          "waist courier returned malformed receipt",
        );
      }

      if (receipt.status === "transport-failure") {
        throw new RemoteInvocationError(
          "transport",
          `waist courier failed: ${receipt.reason ?? "undelivered"}`,
        );
      }

      if (receipt.status === "rejected") {
        const rej = receipt.rejection;
        if (
          receipt.certainty === "not-started" &&
          rej !== undefined &&
          rej.kind === "protocol" &&
          typeof rej.code === "string" &&
          rej.code.length > 0 &&
          typeof rej.path === "string" &&
          rej.path.length > 0 &&
          (rej.issues === undefined ||
            (Array.isArray(rej.issues) &&
              rej.issues.every(
                (issue) =>
                  issue !== null &&
                  typeof issue === "object" &&
                  typeof issue.path === "string" &&
                  typeof issue.message === "string",
              )))
        ) {
          throw rejectionToError(rej);
        }
        throw new RemoteInvocationError(
          "response",
          "waist endpoint returned unvalidated or internal rejection",
        );
      }

      if (receipt.outcome !== undefined) {
        return receipt.outcome;
      }

      throw new RemoteInvocationError(
        "response",
        `waist receipt missing HandoffOutcome (status=${String(receipt.status)})`,
      );
    },

    close() {
      courier.close?.();
    },
  });
}

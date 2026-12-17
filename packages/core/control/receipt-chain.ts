import {
  cloneJson,
  hashJson,
  isSha256Digest,
  jsonEquals,
  type JsonObject,
  type JsonValue,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import { controlError } from "./errors";
import { snapshotReceiptRecord } from "./records";
import type { ReceiptRecord } from "./types";

export const CONTROL_RECEIPT_DOMAIN = "boundary.control-receipt/v1";

export type ReceiptChainAnchor = Readonly<{
  readonly expectedHeadDigest: Sha256Digest;
  readonly expectedHeadSequence: number;
}>;

export type ReceiptChainVerification =
  | Readonly<{
      readonly ok: true;
      readonly length: number;
      readonly headSequence: number;
      readonly headDigest?: Sha256Digest;
    }>
  | Readonly<{
      readonly ok: false;
      readonly index: number;
      readonly reason: string;
    }>;

export function computeReceiptDigest(receipt: ReceiptRecord): Sha256Digest {
  const { receiptDigest: _omit, ...body } = receipt;
  return hashJson(
    CONTROL_RECEIPT_DOMAIN,
    cloneJson(body as unknown as JsonValue, "receipt") as JsonObject,
  );
}

export function stripReceiptChainFields(receipt: ReceiptRecord): ReceiptRecord {
  const {
    sequence: _seq,
    prevReceiptDigest: _prev,
    receiptDigest: _digest,
    ...base
  } = receipt;
  return base;
}

export function validateReceiptChainFields(
  receipt: Record<string, unknown>,
  path: string,
): void {
  const hasSeq = Object.hasOwn(receipt, "sequence");
  const hasPrev = Object.hasOwn(receipt, "prevReceiptDigest");
  const hasDigest = Object.hasOwn(receipt, "receiptDigest");
  if (!hasSeq && !hasPrev && !hasDigest) return;
  const seq = receipt["sequence"];
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) {
    throw controlError(
      "CONTROL_INVALID_RECORD",
      `${path}.sequence`,
      "receipt sequence must be a positive integer",
    );
  }
  if (!hasDigest || !isSha256Digest(receipt["receiptDigest"])) {
    throw controlError(
      "CONTROL_INVALID_RECORD",
      `${path}.receiptDigest`,
      "chained receipt requires a valid receiptDigest",
    );
  }
  if (seq === 1) {
    if (hasPrev) {
      throw controlError(
        "CONTROL_INVALID_RECORD",
        `${path}.prevReceiptDigest`,
        "genesis receipt (sequence 1) must omit prevReceiptDigest",
      );
    }
  } else if (!hasPrev || !isSha256Digest(receipt["prevReceiptDigest"])) {
    throw controlError(
      "CONTROL_INVALID_RECORD",
      `${path}.prevReceiptDigest`,
      "chained receipt with sequence > 1 requires a valid prevReceiptDigest",
    );
  }
}

/** Verify a journal-created receipt matches its candidate, allowing atomic chain assignment. */
export function receiptMatchesCandidate(
  durable: ReceiptRecord,
  candidate: ReceiptRecord,
): boolean {
  if (
    durable.sequence === undefined &&
    durable.prevReceiptDigest === undefined &&
    durable.receiptDigest === undefined
  ) {
    return jsonEquals(
      durable as unknown as JsonValue,
      candidate as unknown as JsonValue,
    );
  }
  const baseDurable = stripReceiptChainFields(durable);
  if (
    !jsonEquals(
      baseDurable as unknown as JsonValue,
      candidate as unknown as JsonValue,
    )
  ) {
    return false;
  }
  return durable.receiptDigest === computeReceiptDigest(durable);
}

export function verifyReceiptChain(
  receipts: readonly ReceiptRecord[],
  anchor?: ReceiptChainAnchor | null,
): ReceiptChainVerification {
  if (!Array.isArray(receipts)) {
    return Object.freeze({ ok: false, index: 0, reason: "receipts must be an array" });
  }
  if (anchor !== undefined && anchor !== null) {
    if (
      typeof anchor !== "object" ||
      !Number.isInteger(anchor.expectedHeadSequence) ||
      anchor.expectedHeadSequence < 1 ||
      !isSha256Digest(anchor.expectedHeadDigest)
    ) {
      return Object.freeze({ ok: false, index: 0, reason: "invalid receipt chain anchor" });
    }
  }
  if (receipts.length === 0) {
    if (anchor !== undefined && anchor !== null) {
      return Object.freeze({
        ok: false,
        index: 0,
        reason: "empty receipt chain does not match expected head anchor",
      });
    }
    return Object.freeze({ ok: true, length: 0, headSequence: 0 });
  }

  let prevDigest: Sha256Digest | undefined;
  for (let index = 0; index < receipts.length; index += 1) {
    let receipt: ReceiptRecord;
    try {
      receipt = snapshotReceiptRecord(receipts[index], `receipts[${index}]`);
    } catch (error) {
      return Object.freeze({
        ok: false,
        index,
        reason: error instanceof Error ? error.message : "invalid receipt record",
      });
    }
    const expectedSequence = index + 1;
    if (receipt.sequence !== expectedSequence) {
      return Object.freeze({
        ok: false,
        index,
        reason: `expected sequence ${expectedSequence}, got ${String(receipt.sequence)}`,
      });
    }
    if (receipt.receiptDigest === undefined || !isSha256Digest(receipt.receiptDigest)) {
      return Object.freeze({
        ok: false,
        index,
        reason: "receiptDigest is missing or invalid",
      });
    }
    if (index === 0) {
      if (receipt.prevReceiptDigest !== undefined) {
        return Object.freeze({
          ok: false,
          index,
          reason: "genesis receipt must omit prevReceiptDigest",
        });
      }
    } else if (receipt.prevReceiptDigest !== prevDigest) {
      return Object.freeze({
        ok: false,
        index,
        reason: "prevReceiptDigest does not match previous receiptDigest",
      });
    }
    const computed = computeReceiptDigest(receipt);
    if (receipt.receiptDigest !== computed) {
      return Object.freeze({
        ok: false,
        index,
        reason: "receiptDigest does not match canonical receipt content",
      });
    }
    prevDigest = receipt.receiptDigest;
  }

  const headSequence = receipts.length;
  const headDigest = prevDigest!;
  if (anchor !== undefined && anchor !== null) {
    if (
      headSequence !== anchor.expectedHeadSequence ||
      headDigest !== anchor.expectedHeadDigest
    ) {
      return Object.freeze({
        ok: false,
        index: receipts.length - 1,
        reason: "receipt chain head does not match external anchor",
      });
    }
  }
  return Object.freeze({ ok: true, length: receipts.length, headSequence, headDigest });
}

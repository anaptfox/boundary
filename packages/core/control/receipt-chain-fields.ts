import { isSha256Digest } from "@foxworth/boundary/program";
import { controlError } from "./errors";

/** Validate optional terminal receipt hash-chaining fields on a receipt record. */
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

import { generateKeyPairSync, sign } from "node:crypto";
import * as A from "@automerge/automerge";
import { describe, expect, it } from "vitest";
import { captureAttestedAutomerge } from "@foxworth/boundary/automerge";

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const author = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return {
    author,
    publish<T>(doc: A.Doc<T>) {
      const signatures = A.signingRequests(doc).map(({ message }) => ({
        message,
        signature: new Uint8Array(sign(null, message, privateKey)),
      }));
      const result = A.insertSignatures(doc, signatures);
      expect(result.outcome.status).toBe("completed");
      return result.doc;
    },
  };
}

describe("captureAttestedAutomerge", () => {
  const receiverAuthor = signer().author;
  const writer = signer();
  const draft = () => A.change(A.init<{ count: number }>({ attested: true, author: writer.author }), d => {
    d.count = 1;
  });

  it("reopens published history with the receiver identity and isolates each read", async () => {
    const doc = writer.publish(draft());
    const capture = captureAttestedAutomerge(doc, { receiverAuthor });
    expect(capture.heads).toEqual(A.getHeads(doc));
    expect(Object.isFrozen(capture.heads)).toBe(true);
    A.free(doc);
    capture.encode().fill(0);
    await expect(capture.read(async source => {
      await Promise.resolve();
      expect(A.getAuthor(source)).toBe(receiverAuthor);
      expect(A.signingRequests(source)).toEqual([]);
      expect(A.getPublishedHeads(source)).toEqual(capture.heads);
      return { count: source.count };
    })).resolves.toEqual({ count: 1 });
    await expect(capture.read(() => { throw new Error("projection failed"); })).rejects.toThrow("projection failed");
    await expect(capture.read(source => source.count)).resolves.toBe(1);
  });

  it("retains both concurrent signed heads and leaves trust decisions to the host", async () => {
    const other = signer();
    let first = writer.publish(draft());
    const second = other.publish(A.change(A.init<{ count: number }>({ attested: true, author: other.author }), d => {
      d.count = 2;
    }));
    try {
      first = A.merge(first, second);
      const capture = captureAttestedAutomerge(first, { receiverAuthor });
      expect(capture.heads).toHaveLength(2);
      await expect(capture.read(source => A.getHeads(source))).resolves.toEqual(capture.heads);
    } finally {
      A.free(first);
      A.free(second);
    }
  });

  it("rejects a draft after a failed signature submission", () => {
    const source = draft();
    const result = A.insertSignatures(source, A.signingRequests(source).map(({ message }) => ({
      message, signature: new Uint8Array(64),
    })));
    try {
      // A processed batch may still contain an invalid individual signature.
      expect(result.outcome.status).toBe("completed");
      expect(A.hasUnpublishedChanges(result.doc)).toBe(true);
      expect(() => captureAttestedAutomerge(result.doc, { receiverAuthor })).toThrow(/unpublished/);
    } finally {
      A.free(result.doc);
    }
  });

  it("rejects draft-only and mixed history without losing pending changes", () => {
    let doc = draft();
    try {
      expect(() => captureAttestedAutomerge(doc, { receiverAuthor })).toThrow(/unpublished/);
      doc = writer.publish(doc);
      doc = A.change(doc, d => { d.count++; });
      expect(() => captureAttestedAutomerge(doc, { receiverAuthor })).toThrow(/unpublished/);
      expect(doc.count).toBe(2);
      expect(A.signingRequests(doc)).toHaveLength(1);
    } finally {
      A.free(doc);
    }
  });

  it("refuses an unsigned document, invalid receiver and unsupported historical fork", () => {
    const plain = A.from({ count: 1 });
    let doc = writer.publish(draft());
    try {
      expect(() => captureAttestedAutomerge(plain, { receiverAuthor })).toThrow(/attested/);
      expect(() => captureAttestedAutomerge(doc, { receiverAuthor: "invalid" })).toThrow();
      const heads = A.getHeads(doc);
      doc = writer.publish(A.change(doc, d => { d.count++; }));
      expect(() => captureAttestedAutomerge(A.view(doc, heads), { receiverAuthor })).toThrow();
    } finally {
      A.free(doc);
      A.free(plain);
    }
  });
});

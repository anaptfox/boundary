import * as Automerge from "@automerge/automerge";
import { normalizeJson, type JsonValue } from "@foxworth/boundary/program";

/** @experimental Boundary snapshot adapter; its API may change incompatibly. */
export interface AutomergeCapture<T> {
  readonly engine: "automerge";
  readonly heads: readonly string[];
  encode(): Uint8Array;
  read<Result extends JsonValue>(
    project: (doc: Automerge.Doc<T>) => Result | PromiseLike<Result>,
  ): Promise<Result>;
}

/**
 * Capture one Automerge version for isolated projections that return portable JSON.
 * @experimental For evaluation; no production support commitment. The API may change incompatibly.
 */
export function captureAutomerge<T>(doc: Automerge.Doc<T>): AutomergeCapture<T> {
  // `save` serializes the backing handle's latest state, which may be newer
  // than a view's advertised heads. Clone first so the captured bytes and
  // heads both describe the exact version supplied by the caller.
  const snapshot = Automerge.clone(doc);
  let snapshotBytes: Uint8Array;
  let heads: readonly string[];
  try {
    snapshotBytes = new Uint8Array(Automerge.save(snapshot));
    heads = Object.freeze([...Automerge.getHeads(snapshot)]);
  } finally {
    Automerge.free(snapshot);
  }

  return isolatedCapture(heads, snapshotBytes, bytes => Automerge.load<T>(bytes));
}

/**
 * Capture a published attested document using a host-selected receiver author.
 * Signature verification does not decide which authors the host trusts.
 * @experimental Requires Automerge 3.6 or newer.
 */
export function captureAttestedAutomerge<T>(
  doc: Automerge.Doc<T>,
  { receiverAuthor }: { readonly receiverAuthor: string },
): AutomergeCapture<T> {
  // Resolve optional APIs at call time so the plain adapter still loads on 3.5.
  const signingRequests = Reflect.get(Automerge, "signingRequests");
  const hasDrafts = Reflect.get(Automerge, "hasUnpublishedChanges");
  if (typeof signingRequests !== "function" || typeof hasDrafts !== "function") {
    throw new Error("Attested capture requires Automerge 3.6 or newer");
  }
  // Even an empty plain document must fail. Automerge rejects this operation
  // on plain documents. A blocked draft may have no outstanding requests.
  signingRequests(doc);
  if (hasDrafts(doc)) throw new Error("Cannot capture unpublished Automerge changes");

  const heads = Object.freeze([...Automerge.getHeads(doc)]);
  const snapshot = Automerge.clone(doc);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Automerge.save(snapshot));
  } finally {
    Automerge.free(snapshot);
  }
  const open = (data: Uint8Array) => Automerge.load<T>(data, { attested: true, author: receiverAuthor });
  // Verify the encoded history before handing any bytes to the caller.
  const verified = open(new Uint8Array(bytes));
  try {
    const restored = Automerge.getHeads(verified);
    if (restored.length !== heads.length || restored.some((head, index) => head !== heads[index])) {
      throw new Error("Attested Automerge capture changed the requested heads");
    }
  } finally {
    Automerge.free(verified);
  }
  return isolatedCapture(heads, bytes, open);
}

function isolatedCapture<T>(
  heads: readonly string[],
  snapshotBytes: Uint8Array,
  open: (bytes: Uint8Array) => Automerge.Doc<T>,
): AutomergeCapture<T> {
  return Object.freeze({
    engine: "automerge" as const,
    heads,
    encode() {
      return new Uint8Array(snapshotBytes);
    },
    async read<Result extends JsonValue>(
      project: (source: Automerge.Doc<T>) => Result | PromiseLike<Result>,
    ): Promise<Result> {
      const source = open(new Uint8Array(snapshotBytes));
      try {
        return normalizeJson(await project(source)) as Result;
      } finally {
        Automerge.free(source);
      }
    },
  });
}

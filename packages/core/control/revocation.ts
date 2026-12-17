import { compareUtf8 } from "#program/internal";
import { controlError } from "./errors";
import { isPrintableNonWhitespaceAsciiKey } from "./idempotency";
import type { AttemptRecord, ControlJournal } from "./types";

export type RevokeResult = Readonly<{
  readonly revoked: true;
  readonly upperBoundAttemptIds: readonly string[];
}>;

export type RevocationFenceJournal = Pick<
  ControlJournal,
  "listProposals" | "findAttemptByProposalDigest"
> &
  Partial<Pick<ControlJournal, "findInFlightAttemptsByRevocationKey">>;

export type RevocationFenceOptions = Readonly<{
  readonly journal?: RevocationFenceJournal;
  readonly requireActiveRoot?: boolean;
}>;

export type RevocationFence = Readonly<{
  isRevoked(key?: string): boolean;
  hasActiveRoot(key: string): boolean;
  registerRoot(key: string): boolean;
  revoke(key: string): Promise<RevokeResult>;
}>;

const activeRootFenceChecks = new WeakMap<
  (revocationKey: string) => boolean,
  () => boolean
>();

export function validateRevocationKey(
  value: unknown,
  path = "control.request.revocationKey",
): string | undefined {
  if (value === undefined) return undefined;
  if (!isPrintableNonWhitespaceAsciiKey(value)) {
    throw controlError(
      "CONTROL_INVALID_REVOCATION_KEY",
      path,
      "revocationKey must be 1..=256 printable non-whitespace ASCII characters",
    );
  }
  return value;
}

/** Fail closed if `isRevoked(key)` returns anything other than `false` or throws. */
export function isControlKeyRevoked(
  isRevoked: ((revocationKey: string) => boolean) | undefined,
  revocationKey: string | undefined,
): boolean {
  if (isRevoked === undefined) return false;
  if (revocationKey === undefined) {
    const enforcesActiveRoots = activeRootFenceChecks.get(isRevoked);
    return enforcesActiveRoots ? enforcesActiveRoots() : false;
  }
  try {
    return isRevoked(revocationKey) !== false;
  } catch {
    return true;
  }
}

export function assertNotRevoked(
  isRevoked: ((revocationKey: string) => boolean) | undefined,
  revocationKey: string | undefined,
  path: string,
): void {
  if (isControlKeyRevoked(isRevoked, revocationKey)) {
    throw controlError(
      "CONTROL_REVOKED",
      path,
      "authority root has been revoked",
    );
  }
}

async function inFlightAttemptIdsForKey(
  journal: RevocationFenceJournal | undefined,
  revocationKey: string,
): Promise<readonly string[]> {
  if (!journal) return Object.freeze([]);
  let attempts: readonly AttemptRecord[];
  if (typeof journal.findInFlightAttemptsByRevocationKey === "function") {
    attempts = await journal.findInFlightAttemptsByRevocationKey(revocationKey);
  } else {
    const proposals = await journal.listProposals();
    const matched = proposals.filter((proposal) => proposal.revocationKey === revocationKey);
    const loaded = await Promise.all(
      matched.map((proposal) => journal.findAttemptByProposalDigest(proposal.proposalDigest)),
    );
    attempts = loaded.filter(
      (attempt): attempt is AttemptRecord =>
        attempt !== undefined &&
        (attempt.execution === "started" || attempt.execution === "uncertain"),
    );
  }
  const ids = [...new Set(attempts.map((attempt) => attempt.id))].sort(compareUtf8);
  return Object.freeze(ids);
}

/**
 * Composable host-owned revocation fence tracking active roots, monotone
 * tombstones, and pre-fence in-flight attempt upper bounds (`FenceBound`).
 */
export function createRevocationFence(
  options: RevocationFenceOptions = {},
): RevocationFence {
  const revokedRoots = new Set<string>();
  const activeRoots = new Set<string>();
  let enforceActiveRoots = options.requireActiveRoot ?? false;

  const isRevoked = (key?: string): boolean => {
    if (key === undefined) return enforceActiveRoots;
    if (!isPrintableNonWhitespaceAsciiKey(key)) return true;
    if (revokedRoots.has(key)) return true;
    if (enforceActiveRoots && !activeRoots.has(key)) return true;
    return false;
  };
  activeRootFenceChecks.set(isRevoked, () => enforceActiveRoots);

  const hasActiveRoot = (key: string): boolean => {
    if (!isPrintableNonWhitespaceAsciiKey(key)) return false;
    return activeRoots.has(key) && !revokedRoots.has(key);
  };

  const registerRoot = (key: string): boolean => {
    const valid = validateRevocationKey(key, "revocationFence.registerRoot")!;
    if (options.requireActiveRoot !== false) {
      enforceActiveRoots = true;
    }
    if (revokedRoots.has(valid)) return false;
    activeRoots.add(valid);
    return true;
  };

  const revoke = async (key: string): Promise<RevokeResult> => {
    const valid = validateRevocationKey(key, "revocationFence.revoke")!;
    // Flip tombstone synchronously before awaiting journal queries so any concurrent
    // admission or pre-apply check observes the revocation immediately.
    activeRoots.delete(valid);
    revokedRoots.add(valid);
    const upperBoundAttemptIds = await inFlightAttemptIdsForKey(options.journal, valid);
    return Object.freeze({ revoked: true as const, upperBoundAttemptIds });
  };

  return Object.freeze({
    isRevoked,
    hasActiveRoot,
    registerRoot,
    revoke,
  });
}

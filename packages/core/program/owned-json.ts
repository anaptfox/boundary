// Package-private: only `json.ts` may stamp. Never re-export this module from a
// public subpath or `#program/internal`; a stamp skips JSON validation.

/** A base constructor that hands an existing object to a subclass field initializer. */
class Passthrough {
  constructor(value: object) {
    return value;
  }
}

/**
 * Only snapshots created here can be trusted by internal identity caches.
 *
 * Ownership is a private class brand stamped on each owned node before it is
 * frozen, not a module-level WeakSet/WeakMap entry per node: weak-collection
 * entries for long-lived, node-dense values caused multi-second synchronous
 * stalls. The brand is invisible to reflection, JSON, and structured clone; it
 * cannot be forged without importing this module and does not tunnel through a Proxy.
 */
export class OwnedJson extends Passthrough {
  /** Canonical (UTF-8 sorted) keys for objects; `null` for arrays. */
  readonly #keys: readonly string[] | null;
  /** Subtree depth, or Infinity if enumeration would break canonical key order. */
  readonly #stringifyDepth: number;

  private constructor(value: object, keys: readonly string[] | null, stringifyDepth: number) {
    super(value);
    this.#keys = keys;
    this.#stringifyDepth = stringifyDepth;
  }

  static stamp<T extends object>(value: T, keys: readonly string[] | null, stringifyDepth: number): T {
    new OwnedJson(value, keys, stringifyDepth);
    return Object.freeze(value);
  }

  static has(value: object): boolean {
    return #keys in value;
  }

  /** Only for values that passed `has`. */
  static keys(value: object): readonly string[] {
    return (value as OwnedJson).#keys!;
  }

  /** Only for values that passed `has`. */
  static stringifyDepth(value: object): number {
    return (value as OwnedJson).#stringifyDepth;
  }
}

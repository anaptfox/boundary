export interface BoundedCounterSnapshot {
  readonly cap: number;
  readonly size: number;
  readonly overflow: number;
  readonly entries: Readonly<Record<string, number>>;
}

export interface BoundedBucketSnapshot<S> {
  readonly cap: number;
  readonly size: number;
  readonly overflow: number;
  readonly entries: Readonly<Record<string, S>>;
}

function validateCap(cap: number, label: string): number {
  if (!Number.isSafeInteger(cap) || cap < 0) {
    throw new RangeError(`${label} cap must be a non-negative safe integer, received ${String(cap)}`);
  }
  return cap;
}

function safeRecordFromEntries<V>(entries: Iterable<readonly [string, V]>): Readonly<Record<string, V>> {
  const out: Record<string, V> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: false,
    });
  }
  return Object.freeze(out);
}

/**
 * Bounded key-to-counter map with a dedicated `overflow` field rather than
 * a reserved map key, eliminating key-collision attacks (e.g. `"__overflow__"`).
 */
export class BoundedCounterMap<K extends string = string> {
  readonly cap: number;
  readonly #entries = new Map<K, number>();
  #overflow = 0;
  #total = 0;

  constructor(cap: number) {
    this.cap = validateCap(cap, "BoundedCounterMap");
  }

  get size(): number {
    return this.#entries.size;
  }

  get overflow(): number {
    return this.#overflow;
  }

  get total(): number {
    return this.#total;
  }

  has(key: K): boolean {
    return this.#entries.has(key);
  }

  get(key: K): number {
    return this.#entries.get(key) ?? 0;
  }

  increment(key: K, delta = 1): boolean {
    if (!Number.isSafeInteger(delta) || delta < 0) {
      throw new RangeError(`BoundedCounterMap delta must be a non-negative safe integer, received ${String(delta)}`);
    }
    this.#total += delta;
    const existing = this.#entries.get(key);
    if (existing !== undefined) {
      this.#entries.set(key, existing + delta);
      return true;
    }
    if (this.#entries.size >= this.cap) {
      this.#overflow += delta;
      return false;
    }
    this.#entries.set(key, delta);
    return true;
  }

  entries(): IterableIterator<[K, number]> {
    return this.#entries.entries();
  }

  keys(): IterableIterator<K> {
    return this.#entries.keys();
  }

  clear(): void {
    this.#entries.clear();
    this.#overflow = 0;
    this.#total = 0;
  }

  snapshot(): BoundedCounterSnapshot {
    return Object.freeze({
      cap: this.cap,
      size: this.#entries.size,
      overflow: this.#overflow,
      entries: safeRecordFromEntries(this.#entries.entries()),
    });
  }
}

/**
 * Bounded key-to-bucket map with a dedicated `overflow` field rather than
 * a reserved sentinel key.
 */
export class BoundedBucketMap<K extends string, V> {
  readonly cap: number;
  readonly #entries = new Map<K, V>();
  readonly #createBucket: (key: K) => V;
  #overflow = 0;

  constructor(cap: number, createBucket: (key: K) => V) {
    this.cap = validateCap(cap, "BoundedBucketMap");
    if (typeof createBucket !== "function") {
      throw new TypeError("BoundedBucketMap createBucket must be a function");
    }
    this.#createBucket = createBucket;
  }

  get size(): number {
    return this.#entries.size;
  }

  get overflow(): number {
    return this.#overflow;
  }

  has(key: K): boolean {
    return this.#entries.has(key);
  }

  get(key: K): V | undefined {
    return this.#entries.get(key);
  }

  getOrCreate(key: K): V | undefined {
    const existing = this.#entries.get(key);
    if (existing !== undefined) return existing;
    if (this.#entries.size >= this.cap) {
      this.#overflow += 1;
      return undefined;
    }
    const created = this.#createBucket(key);
    this.#entries.set(key, created);
    return created;
  }

  entries(): IterableIterator<[K, V]> {
    return this.#entries.entries();
  }

  values(): IterableIterator<V> {
    return this.#entries.values();
  }

  clear(): void {
    this.#entries.clear();
    this.#overflow = 0;
  }

  snapshot<S>(project: (value: V, key: K) => S): BoundedBucketSnapshot<S> {
    const projected: Array<readonly [string, S]> = [];
    for (const [key, value] of this.#entries.entries()) {
      projected.push([key, project(value, key)]);
    }
    return Object.freeze({
      cap: this.cap,
      size: this.#entries.size,
      overflow: this.#overflow,
      entries: safeRecordFromEntries(projected),
    });
  }
}

/**
 * Fixed-capacity LRU cache that tracks every eviction in `evicted` so
 * downstream debt analysis never mistakes evicted state for unused surface.
 */
export class BoundedLruMap<K extends string, V> {
  readonly cap: number;
  readonly #entries = new Map<K, V>();
  #evicted = 0;

  constructor(cap: number) {
    this.cap = validateCap(cap, "BoundedLruMap");
  }

  get size(): number {
    return this.#entries.size;
  }

  get evicted(): number {
    return this.#evicted;
  }

  has(key: K): boolean {
    return this.#entries.has(key);
  }

  peek(key: K): V | undefined {
    return this.#entries.get(key);
  }

  get(key: K): V | undefined {
    const existing = this.#entries.get(key);
    if (existing === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, existing);
    return existing;
  }

  set(key: K, value: V): boolean {
    if (this.cap === 0) {
      this.#evicted += 1;
      return false;
    }
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
      this.#entries.set(key, value);
      return true;
    }
    if (this.#entries.size >= this.cap) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) {
        this.#entries.delete(oldest);
        this.#evicted += 1;
      }
    }
    this.#entries.set(key, value);
    return true;
  }

  getOrCreate(key: K, create: (key: K) => V): V | undefined {
    const existing = this.get(key);
    if (existing !== undefined) return existing;
    if (this.cap === 0) {
      this.#evicted += 1;
      return undefined;
    }
    const created = create(key);
    this.set(key, created);
    return created;
  }

  delete(key: K): boolean {
    return this.#entries.delete(key);
  }

  entries(): IterableIterator<[K, V]> {
    return this.#entries.entries();
  }

  clear(): void {
    this.#entries.clear();
    this.#evicted = 0;
  }
}

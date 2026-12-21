import type { SeamFact, SeamTap } from "@foxworth/boundary";
import { DEFAULT_TRUST_TIER } from "./types";

export const DEFAULT_RING_BUFFER_CAPACITY = 4096;

export type RingDropPolicy = "drop-newest" | "drop-oldest";

export interface RingBufferTapOptions {
  readonly capacity?: number;
  readonly dropPolicy?: RingDropPolicy;
}

export interface RingBufferStats {
  readonly capacity: number;
  readonly observed: number;
  readonly drained: number;
  readonly buffered: number;
  readonly dropped: number;
  readonly droppedSinceLastDrain: number;
  readonly droppedByTier: Readonly<Record<string, number>>;
  readonly lagged: boolean;
}

export interface RingDrainBatch {
  readonly facts: readonly SeamFact[];
  readonly dropped: number;
  readonly droppedByTier?: Readonly<Record<string, number>>;
  readonly lagged: boolean;
  readonly stats: RingBufferStats;
}

export interface RingBufferTap {
  readonly tap: SeamTap;
  drain(maxItems?: number): RingDrainBatch;
  stats(): RingBufferStats;
  reset(): void;
}

function validateCapacity(capacity: number): number {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new RangeError(`ring buffer capacity must be a positive safe integer, received ${String(capacity)}`);
  }
  return capacity;
}

function validateDropPolicy(policy: RingDropPolicy): RingDropPolicy {
  if (policy !== "drop-newest" && policy !== "drop-oldest") {
    throw new TypeError(`ring buffer dropPolicy must be "drop-newest" or "drop-oldest", received ${String(policy)}`);
  }
  return policy;
}

/**
 * Create a fixed-capacity, non-blocking, synchronous circular buffer `SeamTap`.
 *
 * `tap(fact)` runs in O(1), never awaits, never invokes drain callbacks, and never throws.
 * At every instant: `observed === drained + buffered + dropped`.
 */
export function createRingBufferTap(options: RingBufferTapOptions = {}): RingBufferTap {
  const capacity = validateCapacity(options.capacity ?? DEFAULT_RING_BUFFER_CAPACITY);
  const dropPolicy = validateDropPolicy(options.dropPolicy ?? "drop-newest");

  const slots: Array<SeamFact | undefined> = Array.from({ length: capacity }, () => undefined);
  let head = 0;
  let count = 0;
  let observed = 0;
  let drained = 0;
  let dropped = 0;
  let droppedSinceLastDrain = 0;
  const droppedByTier = new Map<string, number>();
  const droppedByTierSinceLastDrain = new Map<string, number>();

  const tierOf = (fact: SeamFact): string => {
    const raw = fact.kind === "invoked" ? fact.header.trustTier : fact.trustTier;
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : DEFAULT_TRUST_TIER;
  };

  const freezeCounts = (source: ReadonlyMap<string, number>): Readonly<Record<string, number>> => {
    const out: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [key, value] of source.entries()) {
      out[key] = value;
    }
    return Object.freeze(out);
  };

  const recordTierDrop = (tier: string): void => {
    droppedByTier.set(tier, (droppedByTier.get(tier) ?? 0) + 1);
    droppedByTierSinceLastDrain.set(tier, (droppedByTierSinceLastDrain.get(tier) ?? 0) + 1);
  };

  const readStats = (): RingBufferStats =>
    Object.freeze({
      capacity,
      observed,
      drained,
      buffered: count,
      dropped,
      droppedSinceLastDrain,
      droppedByTier: freezeCounts(droppedByTier),
      lagged: dropped > 0,
    });

  const tap: SeamTap = (fact: SeamFact): void => {
    observed += 1;
    if (count < capacity) {
      const tail = (head + count) % capacity;
      slots[tail] = fact;
      count += 1;
      return;
    }
    dropped += 1;
    droppedSinceLastDrain += 1;
    if (dropPolicy === "drop-oldest") {
      const evicted = slots[head];
      recordTierDrop(evicted !== undefined ? tierOf(evicted) : tierOf(fact));
      slots[head] = fact;
      head = (head + 1) % capacity;
    } else {
      recordTierDrop(tierOf(fact));
    }
  };

  const drain = (maxItems?: number): RingDrainBatch => {
    let limit = count;
    if (maxItems !== undefined) {
      if (!Number.isSafeInteger(maxItems) || maxItems < 0) {
        throw new RangeError(`drain maxItems must be a non-negative safe integer, received ${String(maxItems)}`);
      }
      if (maxItems < limit) limit = maxItems;
    }

    const facts: SeamFact[] = [];
    for (let i = 0; i < limit; i += 1) {
      const fact = slots[head];
      slots[head] = undefined;
      head = (head + 1) % capacity;
      if (fact !== undefined) facts.push(fact);
    }
    count -= limit;
    drained += limit;

    const batchDropped = droppedSinceLastDrain;
    droppedSinceLastDrain = 0;
    const batchDroppedByTier = freezeCounts(droppedByTierSinceLastDrain);
    droppedByTierSinceLastDrain.clear();

    return Object.freeze({
      facts: Object.freeze(facts),
      dropped: batchDropped,
      droppedByTier: batchDroppedByTier,
      lagged: batchDropped > 0,
      stats: readStats(),
    });
  };

  const reset = (): void => {
    slots.fill(undefined);
    head = 0;
    count = 0;
    observed = 0;
    drained = 0;
    dropped = 0;
    droppedSinceLastDrain = 0;
    droppedByTier.clear();
    droppedByTierSinceLastDrain.clear();
  };

  return Object.freeze({
    tap,
    drain,
    stats: readStats,
    reset,
  });
}

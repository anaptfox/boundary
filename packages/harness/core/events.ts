import { jsonEquals, type JsonObject, type JsonValue } from "@foxworth/boundary/program";
import { createRequestId } from "./envelopes";

export type HarnessEvent<Payload extends JsonValue = JsonValue> = Readonly<{
  kind: "event";
  epoch: string;
  revision: number;
  cursor: string;
  type: string;
  location?: string;
  timestamp: string;
  payload: Payload;
}>;

export type HarnessLagReason = "buffer_overflow" | "epoch_mismatch" | "cursor_expired";

export type HarnessLagEvent = Readonly<{
  kind: "lagged";
  epoch: string;
  revision: number;
  cursor: string;
  type: "lagged";
  dropped: number;
  reason: HarnessLagReason;
  timestamp: string;
}>;

export type ObservationBusEntry = HarnessEvent | HarnessLagEvent;

export function isLagEvent(entry: ObservationBusEntry): entry is HarnessLagEvent {
  return entry.kind === "lagged";
}

export type ParsedEventCursor = Readonly<{
  epoch: string;
  revision: number;
}>;

export function formatEventCursor(epoch: string, revision: number): string {
  return `${epoch}.${revision}`;
}

export function parseEventCursor(cursor: string | null | undefined): ParsedEventCursor | null {
  if (!cursor) return null;
  const trimmed = cursor.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return null;
  const epoch = trimmed.slice(0, dot);
  const revision = Number(trimmed.slice(dot + 1));
  if (!Number.isSafeInteger(revision) || revision < 0) return null;
  return Object.freeze({ epoch, revision });
}

export type ObservationBusOptions = Readonly<{
  epoch?: string;
  maxBuffer?: number;
  maxSubscriberQueue?: number;
  batchWindowMs?: number;
  clock?: () => string;
}>;

export type ObservationSubscribeOptions = Readonly<{
  sinceCursor?: string | null;
  location?: string;
  signal?: AbortSignal;
}>;

export type ObservationSseOptions = Readonly<{
  location?: string;
  sinceCursor?: string | null;
  heartbeatMs?: number;
  batchWindowMs?: number;
}>;

export type ObservationBus = Readonly<{
  readonly epoch: string;
  readonly revision: number;
  readonly cursor: string;
  publish<Payload extends JsonValue>(
    type: string,
    payload: Payload,
    options?: Readonly<{ location?: string }>,
  ): HarnessEvent<Payload>;
  subscribe(
    listener: (entry: ObservationBusEntry) => void,
    options?: ObservationSubscribeOptions,
  ): () => void;
  subscribeBatched(
    listener: (entries: readonly ObservationBusEntry[]) => void,
    options?: ObservationSubscribeOptions & Readonly<{ batchWindowMs?: number }>,
  ): () => void;
  createSseResponse(request: Request, options?: ObservationSseOptions): Response;
}>;

/**
 * Strict observation-only event bus with `epoch.revision` cursors, bounded
 * replay buffer, `Lagged(n)` recovery, optional 10ms micro-batching, and
 * portable SSE streaming with `Last-Event-ID` wake resync.
 */
export function createObservationBus(options: ObservationBusOptions = {}): ObservationBus {
  const epoch = options.epoch ?? createRequestId("epoch");
  const maxBuffer = Math.max(1, options.maxBuffer ?? 256);
  const defaultBatchWindowMs = Math.max(0, options.batchWindowMs ?? 10);
  const clock = options.clock ?? (() => new Date().toISOString());

  let revision = 0;
  const ring: HarnessEvent[] = [];
  const subscribers = new Set<
    Readonly<{
      location?: string;
      deliver: (entry: ObservationBusEntry) => void;
    }>
  >();

  function lagEvent(dropped: number, reason: HarnessLagReason): HarnessLagEvent {
    return Object.freeze({
      kind: "lagged" as const,
      epoch,
      revision,
      cursor: formatEventCursor(epoch, revision),
      type: "lagged" as const,
      dropped,
      reason,
      timestamp: clock(),
    });
  }

  function publish<Payload extends JsonValue>(
    type: string,
    payload: Payload,
    publishOptions: Readonly<{ location?: string }> = {},
  ): HarnessEvent<Payload> {
    if (!type.trim() || type === "lagged" || type === "ready") {
      throw new TypeError(`observation event type "${type}" is reserved or empty`);
    }
    revision += 1;
    const event: HarnessEvent<Payload> = Object.freeze({
      kind: "event" as const,
      epoch,
      revision,
      cursor: formatEventCursor(epoch, revision),
      type,
      ...(publishOptions.location === undefined ? {} : { location: publishOptions.location }),
      timestamp: clock(),
      payload,
    });
    ring.push(event);
    if (ring.length > maxBuffer) {
      ring.shift();
    }
    for (const sub of Array.from(subscribers)) {
      if (sub.location !== undefined && event.location !== sub.location) continue;
      try {
        sub.deliver(event);
      } catch {
        // Subscriber failure cannot disturb other observers or host truth.
      }
    }
    return event;
  }

  function replayInto(
    deliver: (entry: ObservationBusEntry) => void,
    sinceCursor: string | null | undefined,
    location: string | undefined,
  ): void {
    const parsed = parseEventCursor(sinceCursor);
    if (!parsed) return;
    if (parsed.epoch !== epoch) {
      deliver(lagEvent(revision, "epoch_mismatch"));
      return;
    }
    if (parsed.revision >= revision) return;
    const oldest = ring[0]?.revision ?? revision + 1;
    if (parsed.revision + 1 < oldest) {
      const dropped = Math.max(1, oldest - (parsed.revision + 1));
      deliver(lagEvent(dropped, "cursor_expired"));
    }
    for (const event of ring) {
      if (event.revision <= parsed.revision) continue;
      if (location !== undefined && event.location !== location) continue;
      deliver(event);
    }
  }

  function subscribe(
    listener: (entry: ObservationBusEntry) => void,
    subscribeOptions: ObservationSubscribeOptions = {},
  ): () => void {
    if (subscribeOptions.signal?.aborted) {
      return () => undefined;
    }
    const sub = Object.freeze({
      ...(subscribeOptions.location === undefined ? {} : { location: subscribeOptions.location }),
      deliver: listener,
    });
    subscribers.add(sub);
    replayInto(listener, subscribeOptions.sinceCursor, subscribeOptions.location);
    const cleanup = () => {
      subscribers.delete(sub);
      subscribeOptions.signal?.removeEventListener("abort", cleanup);
    };
    subscribeOptions.signal?.addEventListener("abort", cleanup, { once: true });
    return cleanup;
  }

  function subscribeBatched(
    listener: (entries: readonly ObservationBusEntry[]) => void,
    subscribeOptions: ObservationSubscribeOptions & Readonly<{ batchWindowMs?: number }> = {},
  ): () => void {
    const windowMs = Math.max(0, subscribeOptions.batchWindowMs ?? defaultBatchWindowMs);
    let pending: ObservationBusEntry[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (pending.length === 0) return;
      const batch = Object.freeze(pending);
      pending = [];
      listener(batch);
    };

    const unsubscribe = subscribe((entry) => {
      pending.push(entry);
      if (windowMs === 0) {
        flush();
        return;
      }
      if (timer === undefined) {
        timer = setTimeout(flush, windowMs);
      }
    }, subscribeOptions);

    return () => {
      unsubscribe();
      flush();
    };
  }

  function createSseResponse(
    request: Request,
    sseOptions: ObservationSseOptions = {},
  ): Response {
    const encoder = new TextEncoder();
    const url = new URL(request.url);
    const sinceCursor =
      sseOptions.sinceCursor ??
      request.headers.get("last-event-id") ??
      url.searchParams.get("cursor");
    const location = sseOptions.location ?? url.searchParams.get("location") ?? undefined;
    const batchWindowMs = sseOptions.batchWindowMs ?? defaultBatchWindowMs;
    const heartbeatMs = sseOptions.heartbeatMs ?? 25_000;

    let closed = false;
    let unsubscribe: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const stop = () => {
      if (closed) return;
      closed = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      const release = unsubscribe;
      unsubscribe = undefined;
      release?.();
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const enqueueFrame = (chunk: string): boolean => {
            if (closed) return false;
            const bytes = encoder.encode(chunk);
            if ((controller.desiredSize ?? 0) <= 0) {
              const lagged = lagEvent(1, "buffer_overflow");
              try {
                controller.enqueue(
                  encoder.encode(
                    `id: ${lagged.cursor}\nevent: lagged\ndata: ${JSON.stringify(lagged)}\n\n`,
                  ),
                );
              } catch {
                // Stream already closed.
              }
              return false;
            }
            controller.enqueue(bytes);
            return true;
          };

          const onAbort = () => {
            stop();
            try {
              controller.close();
            } catch {
              // Reader already closed.
            }
          };

          request.signal.addEventListener("abort", onAbort, { once: true });
          if (request.signal.aborted) {
            onAbort();
            return;
          }

          const readyPayload = JSON.stringify({
            epoch,
            revision,
            cursor: formatEventCursor(epoch, revision),
          });
          enqueueFrame(`id: ${formatEventCursor(epoch, revision)}\nevent: ready\ndata: ${readyPayload}\n\n`);

          unsubscribe = subscribeBatched(
            (entries) => {
              for (const entry of entries) {
                enqueueFrame(
                  `id: ${entry.cursor}\nevent: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`,
                );
              }
            },
            { sinceCursor, location, batchWindowMs },
          );

          if (heartbeatMs > 0 && Number.isFinite(heartbeatMs)) {
            heartbeat = setInterval(() => {
              enqueueFrame(`: ping ${formatEventCursor(epoch, revision)}\n\n`);
            }, heartbeatMs);
          }
        },
        cancel: stop,
      },
      { highWaterMark: 64 },
    );

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  }

  return Object.freeze({
    get epoch() {
      return epoch;
    },
    get revision() {
      return revision;
    },
    get cursor() {
      return formatEventCursor(epoch, revision);
    },
    publish,
    subscribe,
    subscribeBatched,
    createSseResponse,
  });
}

export type FieldDeltaTracker<T extends JsonObject> = Readonly<{
  diff(next: Partial<T>): Partial<T> | null;
  snapshot(): Readonly<Partial<T>>;
  reset(): void;
}>;

/**
 * Deduplicates unchanged replace-fields across successive status/progress
 * payloads so SSE and UI updates emit only fields that actually changed.
 */
export function createFieldDeltaTracker<T extends JsonObject = JsonObject>(): FieldDeltaTracker<T> {
  const last = new Map<string, JsonValue>();

  return Object.freeze({
    diff(next: Partial<T>): Partial<T> | null {
      const delta: Record<string, JsonValue> = {};
      let changed = false;
      for (const [key, value] of Object.entries(next)) {
        if (value === undefined) continue;
        const previous = last.get(key);
        if (previous !== undefined && jsonEquals(previous, value as JsonValue)) {
          continue;
        }
        last.set(key, value as JsonValue);
        delta[key] = value as JsonValue;
        changed = true;
      }
      return changed ? (Object.freeze(delta) as Partial<T>) : null;
    },
    snapshot(): Readonly<Partial<T>> {
      return Object.freeze(Object.fromEntries(last.entries())) as Readonly<Partial<T>>;
    },
    reset(): void {
      last.clear();
    },
  });
}

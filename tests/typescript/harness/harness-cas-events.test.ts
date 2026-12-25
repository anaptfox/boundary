import { describe, expect, it } from "vitest";
import {
  createFieldDeltaTracker,
  createObservationBus,
  createRevisionStore,
  isLagEvent,
  parseEventCursor,
  shouldHaltTurn,
} from "../../../packages/harness/core/index";

describe("Boundary Harness CAS revision store & strict observation SSE bus", () => {
  it("guards mutations with expectedRevision and supports predicate wait + abort", async () => {
    const store = createRevisionStore({ frame: 0, playing: false });
    expect(store.snapshot().revision).toBe(0);

    const stale = await store.mutate({ expectedRevision: 5 }, (state) => ({
      ...state,
      frame: 10,
    }));
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.delivery).toBe("not_started");
      expect(stale.error.code).toBe("REVISION_CONFLICT");
      expect(stale.error.retry).toBe("refresh");
    }

    const waitPromise = store.wait({
      afterRevision: 0,
      predicate: (snap) => snap.state.frame >= 12,
      timeoutMs: 1_000,
    });

    const m1 = await store.mutate({ expectedRevision: 0 }, (state) => ({
      ...state,
      frame: 5,
    }));
    expect(m1.ok).toBe(true);
    const m2 = await store.mutate({ expectedRevision: 1 }, (state) => ({
      ...state,
      frame: 12,
      playing: true,
    }));
    expect(m2.ok).toBe(true);

    const waited = await waitPromise;
    expect(waited.ok).toBe(true);
    if (waited.ok) {
      expect(waited.value.revision).toBe(2);
      expect(waited.value.state).toEqual({ frame: 12, playing: true });
    }

    // Timeout returns honest stale/not_completed envelope.
    const timedOut = await store.wait({ afterRevision: 99, timeoutMs: 25 });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.error.code).toBe("WAIT_TIMEOUT");
      expect(timedOut.delivery).toBe("not_completed");
    }

    // AbortSignal returns cancelled + haltTurn.
    const ac = new AbortController();
    const waitAborted = store.wait({ afterRevision: 99, timeoutMs: 5_000, signal: ac.signal });
    ac.abort();
    const abortedEnv = await waitAborted;
    expect(shouldHaltTurn(abortedEnv)).toBe(true);
  });

  it("emits epoch.revision observations, replays from cursor, detects Lagged(n), and streams SSE", async () => {
    const bus = createObservationBus({ epoch: "ep1", maxBuffer: 3, batchWindowMs: 0 });
    const e1 = bus.publish("fs.changed", { path: "a.ts" }, { location: "/repo/a" });
    const e2 = bus.publish("compile.updated", { ok: true }, { location: "/repo/a" });
    const e3 = bus.publish("fs.changed", { path: "b.ts" }, { location: "/repo/b" });

    expect(e1.cursor).toBe("ep1.1");
    expect(parseEventCursor(e2.cursor)).toEqual({ epoch: "ep1", revision: 2 });
    expect(e3.cursor).toBe("ep1.3");

    // Replay since ep1.1 scoped to /repo/a yields only e2.
    const replayed: string[] = [];
    const unsub1 = bus.subscribe(
      (entry) => replayed.push(`${entry.type}:${entry.cursor}`),
      { sinceCursor: "ep1.1", location: "/repo/a" },
    );
    unsub1();
    expect(replayed).toEqual(["compile.updated:ep1.2"]);

    // Epoch mismatch emits lagged recovery event.
    const mismatch: string[] = [];
    const unsub2 = bus.subscribe(
      (entry) => mismatch.push(isLagEvent(entry) ? `lag:${entry.reason}` : entry.type),
      { sinceCursor: "old_epoch.4" },
    );
    unsub2();
    expect(mismatch).toEqual(["lag:epoch_mismatch"]);

    // Overflowing ring buffer triggers cursor_expired Lagged(n).
    bus.publish("render.progress", { pct: 50 });
    bus.publish("render.progress", { pct: 100 });
    const expired: string[] = [];
    const unsub3 = bus.subscribe(
      (entry) =>
        expired.push(
          isLagEvent(entry)
            ? `lag:${entry.reason}:${entry.dropped}`
            : `${entry.type}:${entry.revision}`,
        ),
      { sinceCursor: "ep1.1" },
    );
    unsub3();
    expect(expired[0]).toBe("lag:cursor_expired:1");

    // Portable SSE response supports Last-Event-ID wake resync.
    const ac = new AbortController();
    const res = bus.createSseResponse(
      new Request("http://harness.local/events", {
        headers: { "last-event-id": "ep1.4" },
        signal: ac.signal,
      }),
      { batchWindowMs: 0, heartbeatMs: 0 },
    );
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    const chunk1 = await reader.read();
    collected += decoder.decode(chunk1.value);
    const chunk2 = await reader.read();
    collected += decoder.decode(chunk2.value);
    ac.abort();
    await reader.cancel();
    expect(collected).toContain("event: ready");
    expect(collected).toContain("event: render.progress");
    expect(collected).toContain("id: ep1.5");
  });

  it("deduplicates unchanged replace-fields via createFieldDeltaTracker", () => {
    const tracker = createFieldDeltaTracker<{ status: string; progress: number; phase: string }>();
    expect(tracker.diff({ status: "running", progress: 10 })).toEqual({
      status: "running",
      progress: 10,
    });
    expect(tracker.diff({ status: "running", progress: 10 })).toBeNull();
    expect(tracker.diff({ status: "running", progress: 40, phase: "encode" })).toEqual({
      progress: 40,
      phase: "encode",
    });
    expect(tracker.snapshot()).toEqual({ status: "running", progress: 40, phase: "encode" });
  });
});

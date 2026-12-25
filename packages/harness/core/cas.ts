import {
  createRequestId,
  errorEnvelope,
  okEnvelope,
  type HarnessEnvelope,
} from "./envelopes";

export type RevisionState<S> = Readonly<{
  epoch: string;
  revision: number;
  updatedAt: string;
  state: S;
}>;

export type RevisionMutateOptions = Readonly<{
  expectedRevision?: number;
  requestId?: string;
}>;

export type RevisionWaitOptions<S> = Readonly<{
  afterRevision?: number;
  predicate?: (snapshot: RevisionState<S>) => boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  requestId?: string;
}>;

export type RevisionStore<S> = Readonly<{
  readonly epoch: string;
  snapshot(): RevisionState<S>;
  mutate(
    options: RevisionMutateOptions,
    updater: (current: S, snapshot: RevisionState<S>) => S | Promise<S>,
  ): Promise<HarnessEnvelope<RevisionState<S>>>;
  wait(options?: RevisionWaitOptions<S>): Promise<HarnessEnvelope<RevisionState<S>>>;
  subscribe(listener: (snapshot: RevisionState<S>) => void): () => void;
}>;

export type RevisionStoreOptions = Readonly<{
  epoch?: string;
  clock?: () => string;
}>;

/**
 * CAS revision-guarded state store for live surfaces (floating previews,
 * canvases, stateful companions). Serializes mutations, guards against stale
 * writes via `expectedRevision`, and supports bounded predicate `wait()`.
 */
export function createRevisionStore<S>(
  initialState: S,
  options: RevisionStoreOptions = {},
): RevisionStore<S> {
  const epoch = options.epoch ?? createRequestId("epoch");
  const clock = options.clock ?? (() => new Date().toISOString());
  let current: RevisionState<S> = Object.freeze({
    epoch,
    revision: 0,
    updatedAt: clock(),
    state: initialState,
  });

  const listeners = new Set<(snapshot: RevisionState<S>) => void>();
  let queue: Promise<void> = Promise.resolve();

  function notify(snapshot: RevisionState<S>): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener(snapshot);
      } catch {
        // Observer exceptions cannot corrupt committed state.
      }
    }
  }

  function mutate(
    mutateOptions: RevisionMutateOptions,
    updater: (state: S, snapshot: RevisionState<S>) => S | Promise<S>,
  ): Promise<HarnessEnvelope<RevisionState<S>>> {
    const requestId = mutateOptions.requestId ?? createRequestId();
    const task = queue.then(async (): Promise<HarnessEnvelope<RevisionState<S>>> => {
      if (
        mutateOptions.expectedRevision !== undefined &&
        mutateOptions.expectedRevision !== current.revision
      ) {
        return errorEnvelope(
          {
            code: "REVISION_CONFLICT",
            disposition: "conflict",
            message: `Expected revision ${mutateOptions.expectedRevision}, but current revision is ${current.revision}.`,
            retry: "refresh",
            recovery: "Read the latest state snapshot and retry with its current revision.",
            actions: [
              {
                id: "refresh_state",
                label: "Refresh state",
                kind: "refresh",
              },
            ],
            details: {
              epoch,
              expectedRevision: mutateOptions.expectedRevision,
              actualRevision: current.revision,
            },
          },
          { requestId, delivery: "not_started" },
        );
      }

      try {
        const nextState = await updater(current.state, current);
        current = Object.freeze({
          epoch,
          revision: current.revision + 1,
          updatedAt: clock(),
          state: nextState,
        });
        notify(current);
        return okEnvelope(current, { requestId, delivery: "committed" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorEnvelope(
          {
            code: "MUTATION_FAILED",
            disposition: "fault",
            message,
            retry: "never",
          },
          { requestId, delivery: "not_completed" },
        );
      }
    });
    queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  function matches(
    snapshot: RevisionState<S>,
    afterRevision: number | undefined,
    predicate: ((snapshot: RevisionState<S>) => boolean) | undefined,
  ): boolean {
    if (afterRevision !== undefined && snapshot.revision <= afterRevision) return false;
    if (predicate !== undefined && !predicate(snapshot)) return false;
    return true;
  }

  function wait(
    waitOptions: RevisionWaitOptions<S> = {},
  ): Promise<HarnessEnvelope<RevisionState<S>>> {
    const requestId = waitOptions.requestId ?? createRequestId();
    const { afterRevision, predicate, timeoutMs = 10_000, signal } = waitOptions;

    if (signal?.aborted) {
      return Promise.resolve(
        errorEnvelope(
          {
            code: "WAIT_CANCELLED",
            disposition: "cancelled",
            message: "State wait was aborted before completion.",
            retry: "never",
            haltTurn: true,
          },
          { requestId, delivery: "not_completed" },
        ),
      );
    }

    if (matches(current, afterRevision, predicate)) {
      return Promise.resolve(okEnvelope(current, { requestId, delivery: "committed" }));
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
      };

      const finish = (envelope: HarnessEnvelope<RevisionState<S>>) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(envelope);
      };

      const onAbort = () => {
        finish(
          errorEnvelope(
            {
              code: "WAIT_CANCELLED",
              disposition: "cancelled",
              message: "State wait was cancelled by caller signal.",
              retry: "never",
              haltTurn: true,
            },
            { requestId, delivery: "not_completed" },
          ),
        );
      };

      const unsubscribe = subscribe((snapshot) => {
        if (matches(snapshot, afterRevision, predicate)) {
          finish(okEnvelope(snapshot, { requestId, delivery: "committed" }));
        }
      });

      signal?.addEventListener("abort", onAbort, { once: true });

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          finish(
            errorEnvelope(
              {
                code: "WAIT_TIMEOUT",
                disposition: "stale",
                message: `Timed out after ${timeoutMs}ms waiting for state change.`,
                retry: "refresh",
                recovery: "Inspect current state and retry wait if work is still active.",
                details: {
                  epoch,
                  currentRevision: current.revision,
                  ...(afterRevision === undefined ? {} : { afterRevision }),
                },
              },
              { requestId, delivery: "not_completed" },
            ),
          );
        }, timeoutMs);
      }
    });
  }

  function subscribe(listener: (snapshot: RevisionState<S>) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return Object.freeze({
    epoch,
    snapshot: () => current,
    mutate,
    wait,
    subscribe,
  });
}

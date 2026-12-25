import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "@foxworth/boundary/program";
import { acquireServiceLock } from "./local-listener";
import { createRequestId } from "../core/envelopes";
import { isProcessAlive, writePrivateJsonAtomic } from "./xdg";

export type WorkerOwnershipState = "starting" | "owned" | "waiting" | "stopped";

export type DurableJobRecord = Readonly<{
  version: 1;
  jobId: string;
  kind: string;
  location?: string;
  state: WorkerOwnershipState;
  /** 128-bit fenced ownership token rotated on every ownership claim. */
  ownershipToken: string;
  ownerPid?: number;
  workerPid?: number;
  createdAt: string;
  updatedAt: string;
  metadata?: JsonObject;
  result?: JsonObject;
  error?: string;
}>;

export type CreateJobInput = Readonly<{
  jobId?: string;
  kind: string;
  location?: string;
  workerPid?: number;
  ownerPid?: number;
  metadata?: JsonObject;
}>;

export type ReconciledJobReport = Readonly<{
  reattached: readonly DurableJobRecord[];
  orphanedStopped: readonly DurableJobRecord[];
  unchanged: readonly DurableJobRecord[];
}>;

export type JobLedger = Readonly<{
  createJob(input: CreateJobInput): Promise<DurableJobRecord>;
  getJob(jobId: string): Promise<DurableJobRecord | null>;
  listJobs(): Promise<readonly DurableJobRecord[]>;
  claimOwnership(
    jobId: string,
    expectedToken: string,
    options?: Readonly<{ ownerPid?: number; workerPid?: number }>,
  ): Promise<Readonly<{ ok: true; job: DurableJobRecord } | { ok: false; reason: string }>>;
  releaseToWaiting(
    jobId: string,
    ownershipToken: string,
  ): Promise<Readonly<{ ok: true; job: DurableJobRecord } | { ok: false; reason: string }>>;
  markStopped(
    jobId: string,
    ownershipToken: string,
    outcome?: Readonly<{ result?: JsonObject; error?: string }>,
  ): Promise<Readonly<{ ok: true; job: DurableJobRecord } | { ok: false; reason: string }>>;
  reconcileLiveJobs(
    options?: Readonly<{
      ownerPid?: number;
      checkAlive?: (pid: number) => boolean;
    }>,
  ): Promise<ReconciledJobReport>;
}>;

function generateOwnershipToken(): string {
  return randomBytes(16).toString("hex");
}

function safeJobFileName(jobId: string): string {
  const clean = jobId.trim().replace(/[^a-zA-Z0-9._-]+/gu, "_");
  if (!clean || clean === "." || clean === "..") {
    throw new TypeError(`invalid jobId: "${jobId}"`);
  }
  return `${clean}.json`;
}

/**
 * Crash-isolated durable job & worker handoff ledger (`starting -> owned ->
 * waiting -> stopped`) using 128-bit fenced ownership tickets persisted with
 * atomic mode-`0600` files so daemon/Desktop restarts reclaim surviving workers.
 */
export function createJobLedger(
  options: Readonly<{ dir: string; clock?: () => string }>,
): JobLedger {
  const rootDir = path.resolve(options.dir);
  const clock = options.clock ?? (() => new Date().toISOString());

  function jobPath(jobId: string): string {
    const file = path.resolve(rootDir, safeJobFileName(jobId));
    if (!file.startsWith(`${rootDir}${path.sep}`)) {
      throw new Error(`job path escaped ledger directory: ${jobId}`);
    }
    return file;
  }

  async function readJobFile(filePath: string): Promise<DurableJobRecord | null> {
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DurableJobRecord>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== 1 ||
        typeof parsed.jobId !== "string" ||
        typeof parsed.kind !== "string" ||
        typeof parsed.ownershipToken !== "string"
      ) {
        return null;
      }
      return Object.freeze(parsed as DurableJobRecord);
    } catch {
      return null;
    }
  }

  async function save(record: DurableJobRecord): Promise<DurableJobRecord> {
    await writePrivateJsonAtomic(jobPath(record.jobId), record);
    return record;
  }

  async function createJob(input: CreateJobInput): Promise<DurableJobRecord> {
    const now = clock();
    const record: DurableJobRecord = Object.freeze({
      version: 1 as const,
      jobId: input.jobId ?? createRequestId("job"),
      kind: input.kind,
      ...(input.location === undefined ? {} : { location: input.location }),
      state: input.workerPid !== undefined && input.ownerPid !== undefined ? "owned" : "starting",
      ownershipToken: generateOwnershipToken(),
      ...(input.ownerPid === undefined ? {} : { ownerPid: input.ownerPid }),
      ...(input.workerPid === undefined ? {} : { workerPid: input.workerPid }),
      createdAt: now,
      updatedAt: now,
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    });
    return save(record);
  }

  async function getJob(jobId: string): Promise<DurableJobRecord | null> {
    return readJobFile(jobPath(jobId));
  }

  async function listJobs(): Promise<readonly DurableJobRecord[]> {
    try {
      const entries = await readdir(rootDir, { withFileTypes: true });
      const jobs: DurableJobRecord[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const job = await readJobFile(path.join(rootDir, entry.name));
        if (job) jobs.push(job);
      }
      jobs.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
      return Object.freeze(jobs);
    } catch {
      return Object.freeze([]);
    }
  }

  async function claimOwnership(
    jobId: string,
    expectedToken: string,
    claimOptions: Readonly<{ ownerPid?: number; workerPid?: number }> = {},
  ): Promise<Readonly<{ ok: true; job: DurableJobRecord } | { ok: false; reason: string }>> {
    const existing = await getJob(jobId);
    if (!existing) return Object.freeze({ ok: false as const, reason: "job_not_found" });
    if (existing.state === "stopped") {
      return Object.freeze({ ok: false as const, reason: "job_already_stopped" });
    }
    if (existing.ownershipToken !== expectedToken) {
      return Object.freeze({ ok: false as const, reason: "fenced_token_mismatch" });
    }
    const updated: DurableJobRecord = Object.freeze({
      ...existing,
      state: "owned" as const,
      ownershipToken: generateOwnershipToken(),
      ownerPid: claimOptions.ownerPid ?? process.pid,
      ...(claimOptions.workerPid === undefined ? {} : { workerPid: claimOptions.workerPid }),
      updatedAt: clock(),
    });
    await save(updated);
    return Object.freeze({ ok: true as const, job: updated });
  }

  async function releaseToWaiting(
    jobId: string,
    ownershipToken: string,
  ): Promise<Readonly<{ ok: true; job: DurableJobRecord } | { ok: false; reason: string }>> {
    const existing = await getJob(jobId);
    if (!existing) return Object.freeze({ ok: false as const, reason: "job_not_found" });
    if (existing.state === "stopped") {
      return Object.freeze({ ok: false as const, reason: "job_already_stopped" });
    }
    if (existing.ownershipToken !== ownershipToken) {
      return Object.freeze({ ok: false as const, reason: "fenced_token_mismatch" });
    }
    const { ownerPid: _dropped, ...withoutOwner } = existing;
    const updated: DurableJobRecord = Object.freeze({
      ...withoutOwner,
      state: "waiting" as const,
      updatedAt: clock(),
    });
    await save(updated);
    return Object.freeze({ ok: true as const, job: updated });
  }

  async function markStopped(
    jobId: string,
    ownershipToken: string,
    outcome: Readonly<{ result?: JsonObject; error?: string }> = {},
  ): Promise<Readonly<{ ok: true; job: DurableJobRecord } | { ok: false; reason: string }>> {
    const existing = await getJob(jobId);
    if (!existing) return Object.freeze({ ok: false as const, reason: "job_not_found" });
    if (existing.ownershipToken !== ownershipToken) {
      return Object.freeze({ ok: false as const, reason: "fenced_token_mismatch" });
    }
    const updated: DurableJobRecord = Object.freeze({
      ...existing,
      state: "stopped" as const,
      updatedAt: clock(),
      ...(outcome.result === undefined ? {} : { result: outcome.result }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    });
    await save(updated);
    return Object.freeze({ ok: true as const, job: updated });
  }

  async function reconcileLiveJobs(
    reconcileOptions: Readonly<{
      ownerPid?: number;
      checkAlive?: (pid: number) => boolean;
    }> = {},
  ): Promise<ReconciledJobReport> {
    const checkAlive = reconcileOptions.checkAlive ?? isProcessAlive;
    const newOwnerPid = reconcileOptions.ownerPid ?? process.pid;
    const jobs = await listJobs();
    const reattached: DurableJobRecord[] = [];
    const orphanedStopped: DurableJobRecord[] = [];
    const unchanged: DurableJobRecord[] = [];

    for (const job of jobs) {
      if (job.state === "stopped") {
        unchanged.push(job);
        continue;
      }
      const workerAlive = job.workerPid !== undefined && checkAlive(job.workerPid);
      const ownerAlive = job.ownerPid !== undefined && checkAlive(job.ownerPid);

      if (!workerAlive) {
        const stopped = await save(
          Object.freeze({
            ...job,
            state: "stopped" as const,
            error: job.error ?? "worker_exited_during_handoff",
            updatedAt: clock(),
          }),
        );
        orphanedStopped.push(stopped);
      } else if (job.state === "waiting" || !ownerAlive) {
        const claimed = await save(
          Object.freeze({
            ...job,
            state: "owned" as const,
            ownershipToken: generateOwnershipToken(),
            ownerPid: newOwnerPid,
            updatedAt: clock(),
          }),
        );
        reattached.push(claimed);
      } else {
        unchanged.push(job);
      }
    }

    return Object.freeze({
      reattached: Object.freeze(reattached),
      orphanedStopped: Object.freeze(orphanedStopped),
      unchanged: Object.freeze(unchanged),
    });
  }

  // Reconciliation spans jobs. Use the same filesystem transaction for every
  // writer so a stale snapshot cannot overwrite a concurrent ownership rotation.
  async function mutate<T>(write: () => Promise<T>): Promise<T> {
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
    const unlock = await acquireServiceLock(path.join(rootDir, ".jobs.lock"));
    try {
      return await write();
    } finally {
      await unlock();
    }
  }

  return Object.freeze({
    createJob: input => mutate(() => createJob(input)),
    getJob,
    listJobs,
    claimOwnership: (...args) => mutate(() => claimOwnership(...args)),
    releaseToWaiting: (...args) => mutate(() => releaseToWaiting(...args)),
    markStopped: (...args) => mutate(() => markStopped(...args)),
    reconcileLiveJobs: options => mutate(() => reconcileLiveJobs(options)),
  } satisfies JobLedger);
}

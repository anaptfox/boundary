import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export type ServiceTransport =
  | Readonly<{ kind: "tcp"; host: string; port: number; url: string }>
  | Readonly<{ kind: "unix"; socketPath: string }>;

export type ServiceRecord = Readonly<{
  version: 1;
  app: string;
  appVersion: string;
  protocolVersion: number;
  pid: number;
  epoch: string;
  startedAt: string;
  transport: ServiceTransport;
  token?: string;
}>;

export type ParsedSemver = Readonly<{
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
}>;

export type EvictionDecision = Readonly<{
  evict: boolean;
  reason:
    | "process_dead"
    | "newer_version"
    | "newer_protocol"
    | "force_evict"
    | "same_version_running"
    | "newer_leader_running";
}>;

function sanitizeAppSlug(app: string): string {
  const slug = app.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, "-");
  if (!slug || slug === "." || slug === "..") {
    throw new TypeError(`invalid app name for XDG state path: "${app}"`);
  }
  return slug;
}

/**
 * Resolve XDG state directory (`$XDG_STATE_HOME/<app>` or `~/.local/state/<app>`).
 * Never falls back to `/tmp` (which macOS purges and shares across processes).
 */
export function resolveXdgStateDir(
  app: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const slug = sanitizeAppSlug(app);
  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  const base =
    xdgStateHome && path.isAbsolute(xdgStateHome)
      ? xdgStateHome
      : path.join(home, ".local", "state");
  return path.join(base, slug);
}

export function resolveServiceFilePath(
  app: string,
  env?: Readonly<Record<string, string | undefined>>,
  home?: string,
): string {
  return path.join(resolveXdgStateDir(app, env, home), "service.json");
}

export function resolveSocketPath(
  app: string,
  env?: Readonly<Record<string, string | undefined>>,
  home?: string,
): string {
  const stateDir = resolveXdgStateDir(app, env, home);
  const slug = sanitizeAppSlug(app);
  const preferred = path.join(stateDir, `${slug}.sock`);
  // macOS sun_path limit is 104 bytes; keep a shorter filename if near the limit.
  return Buffer.byteLength(preferred, "utf8") < 100
    ? preferred
    : path.join(stateDir, "s.sock");
}

export function parseSemver(input: string): ParsedSemver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(
    input.trim(),
  );
  if (!match) return null;
  const prerelease = match[4] ? match[4].split(".") : [];
  return Object.freeze({
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: Object.freeze(prerelease),
  });
}

export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return left.localeCompare(right);
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < len; index += 1) {
    const la = a.prerelease[index];
    const rb = b.prerelease[index];
    if (la === undefined) return -1;
    if (rb === undefined) return 1;
    const na = /^\d+$/u.test(la) ? Number(la) : null;
    const nb = /^\d+$/u.test(rb) ? Number(rb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (la !== rb) {
      return la < rb ? -1 : 1;
    }
  }
  return 0;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Semver-convergent leader eviction policy:
 * - Evicts dead PIDs, older semver leaders, or older protocol versions.
 * - Never evicts a live newer leader (prevents downgrade thrashing).
 */
export function shouldEvict(
  running: Pick<ServiceRecord, "appVersion" | "protocolVersion" | "pid">,
  contender: Readonly<{
    appVersion: string;
    protocolVersion: number;
    force?: boolean;
  }>,
  options: Readonly<{ checkAlive?: (pid: number) => boolean }> = {},
): EvictionDecision {
  const alive = (options.checkAlive ?? isProcessAlive)(running.pid);
  if (!alive) {
    return Object.freeze({ evict: true, reason: "process_dead" as const });
  }
  const cmp = compareSemver(contender.appVersion, running.appVersion);
  if (cmp > 0) {
    return Object.freeze({ evict: true, reason: "newer_version" as const });
  }
  if (cmp < 0) {
    return Object.freeze({ evict: false, reason: "newer_leader_running" as const });
  }
  if (contender.protocolVersion > running.protocolVersion) {
    return Object.freeze({ evict: true, reason: "newer_protocol" as const });
  }
  if (contender.force === true) {
    return Object.freeze({ evict: true, reason: "force_evict" as const });
  }
  return Object.freeze({ evict: false, reason: "same_version_running" as const });
}

export async function writePrivateJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
  await chmod(tempPath, 0o600).catch(() => undefined);
  await rename(tempPath, filePath);
}

export async function writeServiceRecord(
  filePath: string,
  record: ServiceRecord,
): Promise<void> {
  await writePrivateJsonAtomic(filePath, record);
}

export async function readServiceRecord(filePath: string): Promise<ServiceRecord | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ServiceRecord>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.app !== "string" ||
      typeof parsed.appVersion !== "string" ||
      typeof parsed.protocolVersion !== "number" ||
      typeof parsed.pid !== "number" ||
      typeof parsed.epoch !== "string" ||
      !parsed.transport ||
      typeof parsed.transport !== "object"
    ) {
      return null;
    }
    return Object.freeze(parsed as ServiceRecord);
  } catch {
    return null;
  }
}

export async function removeServiceRecordIfOwned(
  filePath: string,
  pid: number,
  instance?: Pick<ServiceRecord, "epoch" | "startedAt">,
): Promise<boolean> {
  const current = await readServiceRecord(filePath);
  if (!current || current.pid !== pid) return false;
  if (instance && (current.epoch !== instance.epoch || current.startedAt !== instance.startedAt)) return false;
  try {
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

import { readFile, stat, unlink } from "node:fs/promises";
import type { InteractionMode, Sha256Digest } from "@foxworth/boundary/program";
import { isSha256Digest } from "@foxworth/boundary/program";
import type { GrantRecord, GrantScope } from "../core/grants";
import { writePrivateJsonAtomic, type ServiceTransport } from "./xdg";

export type ConnectionFileRecord = Readonly<{
  version: 1;
  app: string;
  grantId: string;
  label: string;
  preset?: string;
  transport: ServiceTransport;
  token: string;
  bindingDigest: Sha256Digest;
  snapshotDigest: Sha256Digest;
  interactions: readonly string[];
  modes: readonly InteractionMode[];
  scope: GrantScope;
  createdAt: string;
  expiresAt?: string;
}>;

export type ReadConnectionFileOptions = Readonly<{
  /** Refuse files readable by group or world on POSIX (default true). */
  enforcePermissions?: boolean;
  /** Reject expired grants (default true). */
  enforceExpiry?: boolean;
  nowIso?: string;
}>;

export function buildConnectionFileRecord(
  options: Readonly<{
    app: string;
    transport: ServiceTransport;
    grant: GrantRecord;
  }>,
): ConnectionFileRecord {
  return Object.freeze({
    version: 1 as const,
    app: options.app,
    grantId: options.grant.grantId,
    label: options.grant.label,
    ...(options.grant.preset === undefined ? {} : { preset: options.grant.preset }),
    transport: options.transport,
    token: options.grant.token,
    bindingDigest: options.grant.bindingDigest,
    snapshotDigest: options.grant.snapshotDigest,
    interactions: options.grant.interactions,
    modes: options.grant.modes,
    scope: options.grant.scope,
    createdAt: options.grant.createdAt,
    ...(options.grant.expiresAt === undefined ? {} : { expiresAt: options.grant.expiresAt }),
  });
}

/** Write a scoped grant/connection file atomically with mode `0600`. */
export async function writeConnectionFile(
  filePath: string,
  record: ConnectionFileRecord,
): Promise<void> {
  await writePrivateJsonAtomic(filePath, record);
}

/**
 * Read and validate a mode-`0600` scoped connection/grant file. Refuses
 * group/world-readable files on POSIX by default.
 */
export async function readConnectionFile(
  filePath: string,
  options: ReadConnectionFileOptions = {},
): Promise<ConnectionFileRecord> {
  const enforcePermissions = options.enforcePermissions ?? true;
  const enforceExpiry = options.enforceExpiry ?? true;

  if (enforcePermissions && process.platform !== "win32") {
    const info = await stat(filePath);
    if ((info.mode & 0o077) !== 0) {
      throw new Error(
        `Connection file "${filePath}" has unsafe permissions (${(info.mode & 0o777).toString(8)}); expected 0600`,
      );
    }
  }

  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<ConnectionFileRecord>;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== 1 ||
    typeof parsed.app !== "string" ||
    typeof parsed.grantId !== "string" ||
    typeof parsed.label !== "string" ||
    typeof parsed.token !== "string" ||
    !parsed.token ||
    !isSha256Digest(parsed.bindingDigest) ||
    !isSha256Digest(parsed.snapshotDigest) ||
    !Array.isArray(parsed.interactions) ||
    !Array.isArray(parsed.modes) ||
    !parsed.transport ||
    typeof parsed.transport !== "object"
  ) {
    throw new Error(`Connection file "${filePath}" is malformed`);
  }

  if (enforceExpiry && typeof parsed.expiresAt === "string") {
    const nowMs = Date.parse(options.nowIso ?? new Date().toISOString());
    if (Date.parse(parsed.expiresAt) <= nowMs) {
      throw new Error(`Connection file "${filePath}" expired at ${parsed.expiresAt}`);
    }
  }

  return Object.freeze(parsed as ConnectionFileRecord);
}

export async function removeConnectionFile(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

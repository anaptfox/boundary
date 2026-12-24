import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { SpillFormat, SpillSink, SpillWriteRequest } from "../core/discovery";

function extensionForFormat(format: SpillFormat): string {
  switch (format) {
    case "json":
      return "json";
    case "ndjson":
      return "ndjson";
    case "html":
    case "dom":
      return "html";
    case "text":
      return "txt";
  }
}

function safeArtifactId(id: string): string {
  const cleaned = id.trim().replace(/[^a-zA-Z0-9._-]+/gu, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new TypeError(`invalid artifact spill id: "${id}"`);
  }
  return cleaned;
}

/**
 * Node filesystem spill sink writing oversized tool outputs atomically into
 * `<dir>/<id>.<ext>` (mode `0600`) with path-traversal protection.
 */
export function createFileSpillSink(
  options: Readonly<{ dir: string; mode?: number }>,
): SpillSink {
  const rootDir = path.resolve(options.dir);
  const mode = options.mode ?? 0o600;

  return Object.freeze({
    async write(request: SpillWriteRequest): Promise<string> {
      await mkdir(rootDir, { recursive: true, mode: 0o700 });
      const fileName = `${safeArtifactId(request.id)}.${extensionForFormat(request.format)}`;
      const targetPath = path.resolve(rootDir, fileName);
      if (!targetPath.startsWith(`${rootDir}${path.sep}`)) {
        throw new Error(`Spill path escaped artifact root: ${fileName}`);
      }
      const tempPath = `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      await writeFile(tempPath, request.content, { encoding: "utf8", mode });
      await chmod(tempPath, mode).catch(() => undefined);
      await rename(tempPath, targetPath);
      return targetPath;
    },
  });
}

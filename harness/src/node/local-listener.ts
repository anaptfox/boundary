import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, link, lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createConnection, type Server } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isProcessAlive, type ServiceTransport } from "./xdg";

type PathIdentity = Pick<Stats, "dev" | "ino">;

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException)?.code === code;
}

export function addressInUse(message: string): Error {
  return Object.assign(new Error(message), { code: "EADDRINUSE" });
}

async function unlinkIfOwned(file: string, identity: PathIdentity): Promise<void> {
  try {
    const current = await lstat(file);
    if (current.dev === identity.dev && current.ino === identity.ino) await unlink(file);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

/** Acquire the startup transaction without replacing another starter's lock. */
export async function tryServiceLock(file: string): Promise<(() => Promise<void>) | null> {
  const candidate = `${file}.${randomBytes(8).toString("hex")}`;
  try {
    await writeFile(candidate, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
  try {
    const ownership = await lstat(candidate);
    try {
      await link(candidate, file);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      try {
        const incumbent = await lstat(file);
        if (!incumbent.isFile()) throw addressInUse(`Invalid daemon startup lock at ${file}`);
        const pid = Number(await readFile(file, "utf8"));
        if (!Number.isSafeInteger(pid) || pid <= 0) {
          throw addressInUse(`Invalid daemon startup lock at ${file}`);
        }
        if (!isProcessAlive(pid)) await unlinkIfOwned(file, incumbent);
      } catch (readError) {
        if (!hasCode(readError, "ENOENT")) throw readError;
      }
      return null;
    }
    return () => unlinkIfOwned(file, ownership);
  } finally {
    await unlink(candidate).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
  }
}

export async function acquireServiceLock(file: string): Promise<() => Promise<void>> {
  const deadline = performance.now() + 5_000;
  do {
    const unlock = await tryServiceLock(file);
    if (unlock) return unlock;
    await sleep(20);
  } while (performance.now() < deadline);
  throw addressInUse(`A daemon is still starting at ${file}`);
}

export async function probeListener(transport: ServiceTransport): Promise<string> {
  return new Promise((resolve) => {
    const socket = createConnection(transport.kind === "unix"
      ? { path: transport.socketPath }
      : { host: transport.host, port: transport.port });
    const timer = setTimeout(() => finish("ETIMEDOUT"), 500);
    function finish(result: string) {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    }
    socket.once("connect", () => finish("listening"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code ?? "EIO"));
  });
}

export function listen(server: Server, target: string | { port: number; host: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(typeof target === "string" ? { path: target } : target, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export async function listenOwnedUnixSocket(
  server: Server,
  socketPath: string,
): Promise<() => Promise<void>> {
  const directory = path.dirname(socketPath);
  const temporaryPath = path.join(directory, `.h${randomBytes(4).toString("hex")}`);
  const pathLimit = process.platform === "darwin" ? 103 : 107;
  if (Buffer.byteLength(socketPath) > pathLimit || Buffer.byteLength(temporaryPath) > pathLimit) {
    throw Object.assign(new Error(`Daemon socket directory requires a shorter path: ${directory}`), {
      code: "ENAMETOOLONG",
    });
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });

  let previous: Stats | undefined;
  try {
    previous = await lstat(socketPath);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  if (previous) {
    if (!previous.isSocket()) {
      throw Object.assign(new Error(`Daemon socket path already exists: ${socketPath}`), { code: "EEXIST" });
    }
    const result = await probeListener({ kind: "unix", socketPath });
    if (result !== "ECONNREFUSED" && result !== "ENOENT") {
      throw addressInUse(`Daemon socket may still be in use: ${socketPath}`);
    }
    await unlinkIfOwned(socketPath, previous);
  }

  await listen(server, temporaryPath);
  try {
    const identity = await lstat(temporaryPath);
    await chmod(temporaryPath, 0o600);
    try {
      await link(temporaryPath, socketPath);
    } catch (error) {
      if (hasCode(error, "EEXIST")) throw addressInUse(`Daemon socket is already in use: ${socketPath}`);
      throw error;
    }
    // Node only knows about its temporary bound path. Closing the server
    // cannot make it unlink another listener's public endpoint.
    return () => unlinkIfOwned(socketPath, identity);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
}

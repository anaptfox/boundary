import { mkdir } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { sendFetchResponse, toFetchRequest } from "@foxworth/boundary/http/node";
import { createHarnessClient, type HarnessClient, type HarnessClientOptions } from "../core/client";
import type { ServerFetch } from "../core/message-port";
import type { HarnessHealth, HarnessServer } from "../core/server";
import {
  acquireServiceLock,
  addressInUse,
  listen,
  listenOwnedUnixSocket,
  probeListener,
  tryServiceLock,
} from "./local-listener";
import {
  isProcessAlive,
  readServiceRecord,
  removeServiceRecordIfOwned,
  resolveServiceFilePath,
  resolveSocketPath,
  resolveXdgStateDir,
  shouldEvict,
  writeServiceRecord,
  type EvictionDecision,
  type ServiceRecord,
  type ServiceTransport,
} from "./xdg";

/**
 * Create a Fetch-compatible `ServerFetch` client that communicates over a
 * local Unix domain socket using `node:http`.
 */
export function createUnixSocketFetch(socketPath: string): ServerFetch {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const method = request.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const bodyBuffer = hasBody ? Buffer.from(await request.arrayBuffer()) : undefined;
    if (bodyBuffer !== undefined) {
      headers["content-length"] = String(bodyBuffer.byteLength);
    }

    return new Promise<Response>((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
        },
        (res) => {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(key, item);
            } else {
              responseHeaders.set(key, value);
            }
          }
          const status = res.statusCode ?? 500;
          const body =
            status === 204 || status === 304 || method === "HEAD"
              ? null
              : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
          resolve(new Response(body, { status, headers: responseHeaders }));
        },
      );

      const onAbort = () => {
        req.destroy(new Error("request aborted"));
      };
      if (request.signal.aborted) {
        onAbort();
        return;
      }
      request.signal.addEventListener("abort", onAbort, { once: true });
      req.on("error", (error) => {
        request.signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      req.on("close", () => {
        request.signal.removeEventListener("abort", onAbort);
      });

      if (bodyBuffer && bodyBuffer.byteLength > 0) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  };
}

/** Build a `ServerFetch` targeting any discovered `ServiceTransport` (TCP or Unix socket). */
export function createServiceFetch(transport: ServiceTransport): Readonly<{
  fetch: ServerFetch;
  baseUrl: string;
}> {
  if (transport.kind === "unix") {
    return Object.freeze({
      fetch: createUnixSocketFetch(transport.socketPath),
      baseUrl: "http://harness.local",
    });
  }
  return Object.freeze({
    fetch: (request: Request) => globalThis.fetch(request),
    baseUrl: transport.url,
  });
}

/** Probe `/health` on an existing `ServiceRecord` within `timeoutMs`. */
export async function probeServiceHealth(
  record: ServiceRecord,
  timeoutMs = 1_500,
): Promise<HarnessHealth | null> {
  const { fetch: serviceFetch, baseUrl } = createServiceFetch(record.transport);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await serviceFetch(
      new Request(`${baseUrl}/health`, { method: "GET", signal: controller.signal }),
    );
    if (!response.ok) return null;
    const json = (await response.json()) as Partial<HarnessHealth>;
    if (
      !json || json.ok !== true
      || json.app !== record.app
      || json.version !== record.appVersion
      || json.protocolVersion !== record.protocolVersion
      || json.epoch !== record.epoch
    ) return null;
    return json as HarnessHealth;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type StartLocalDaemonOptions = Readonly<{
  server: HarnessServer<any>;
  stateDir?: string;
  serviceFilePath?: string;
  transport?: "tcp" | "unix";
  host?: string;
  port?: number;
  socketPath?: string;
  token?: string;
  forceEvict?: boolean;
  /** Optional hook to gracefully terminate an older leader before takeover. */
  evictLeader?: (existing: ServiceRecord, decision: EvictionDecision) => void | Promise<void>;
}>;

export type StartedLocalDaemon =
  | Readonly<{
      status: "started";
      record: ServiceRecord;
      serviceFilePath: string;
      fetch: ServerFetch;
      baseUrl: string;
      close(): Promise<void>;
    }>
  | Readonly<{
      status: "existing";
      record: ServiceRecord;
      health: HarnessHealth;
      decision: EvictionDecision;
      serviceFilePath: string;
      fetch: ServerFetch;
      baseUrl: string;
    }>;

const localLeaders = new Map<string, Pick<Extract<StartedLocalDaemon, { status: "started" }>, "record" | "close">>();

async function defaultEvictLeader(existing: ServiceRecord, serviceFilePath: string): Promise<void> {
  if (existing.pid === process.pid) {
    const local = localLeaders.get(serviceFilePath);
    if (local && local.record.epoch === existing.epoch && local.record.startedAt === existing.startedAt) {
      await local.close();
    }
    return;
  }
  try {
    process.kill(existing.pid, "SIGTERM");
  } catch {
    // Leader already exited.
  }
}

async function waitForLeaderExit(record: ServiceRecord): Promise<void> {
  const deadline = performance.now() + 1_500;
  do {
    const probe = await probeListener(record.transport);
    if (probe === "ECONNREFUSED" || probe === "ENOENT") return;
    await sleep(20);
  } while (performance.now() < deadline);
  throw addressInUse(`The previous ${record.app} daemon is still listening`);
}

/**
 * Start a warm local daemon exposing one `HarnessServer` (`ServerFetch`) over
 * loopback TCP (`127.0.0.1`) or a mode-`0600` Unix domain socket, coordinated
 * by XDG `service.json` with semver-convergent leader eviction.
 */
export async function startLocalDaemon(
  options: StartLocalDaemonOptions,
): Promise<StartedLocalDaemon> {
  const stateDir = options.stateDir ?? resolveXdgStateDir(options.server.app);
  const serviceFilePath = path.resolve(options.serviceFilePath ?? path.join(stateDir, "service.json"));
  const lockPath = `${serviceFilePath}.lock`;
  await mkdir(path.dirname(serviceFilePath), { recursive: true, mode: 0o700 });
  const unlock = await acquireServiceLock(lockPath);
  try {
    return await startUnderLock(options, serviceFilePath, lockPath);
  } finally {
    await unlock();
  }
}

async function startUnderLock(
  options: StartLocalDaemonOptions,
  serviceFilePath: string,
  lockPath: string,
): Promise<StartedLocalDaemon> {
  const existing = await readServiceRecord(serviceFilePath);

  if (existing) {
    if (existing.app !== options.server.app) {
      throw addressInUse(`Daemon service record belongs to ${existing.app}`);
    }
    const health = await probeServiceHealth(existing);
    if (health && isProcessAlive(existing.pid)) {
      const decision = shouldEvict(existing, {
        appVersion: options.server.version,
        protocolVersion: options.server.protocolVersion,
        force: options.forceEvict,
      });
      if (!decision.evict) {
        const client = createServiceFetch(existing.transport);
        return Object.freeze({
          status: "existing" as const,
          record: existing,
          health,
          decision,
          serviceFilePath,
          fetch: client.fetch,
          baseUrl: client.baseUrl,
        });
      }
      if (options.evictLeader) await options.evictLeader(existing, decision);
      else await defaultEvictLeader(existing, serviceFilePath);
      await waitForLeaderExit(existing);
    } else {
      const probe = await probeListener(existing.transport);
      if (probe !== "ECONNREFUSED" && probe !== "ENOENT") {
        throw addressInUse(`A listener occupies the daemon endpoint without matching its service record`);
      }
    }
  }

  const mode = options.transport ?? "tcp";
  const httpServer = http.createServer(async (req, res) => {
    try {
      const fetchRequest = toFetchRequest(req, {
        origin: mode === "unix" ? "http://harness.local" : undefined,
      });
      const response = await options.server.fetch(fetchRequest);
      await sendFetchResponse(res, response, req.method ?? "GET");
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ ok: false, error: { code: "DAEMON_INTERNAL_ERROR" } }));
      }
    }
  });

  let transport: ServiceTransport;
  let removeSocket: (() => Promise<void>) | undefined;
  if (mode === "unix") {
    const socketPath =
      options.socketPath ??
      (options.stateDir
        ? path.join(options.stateDir, "daemon.sock")
        : resolveSocketPath(options.server.app));
    removeSocket = await listenOwnedUnixSocket(httpServer, socketPath);
    transport = Object.freeze({ kind: "unix" as const, socketPath });
  } else {
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? 0;
    await listen(httpServer, { port, host });
    const addr = httpServer.address() as AddressInfo;
    transport = Object.freeze({
      kind: "tcp" as const,
      host,
      port: addr.port,
      url: `http://${host}:${addr.port}`,
    });
  }

  const record: ServiceRecord = Object.freeze({
    version: 1 as const,
    app: options.server.app,
    appVersion: options.server.version,
    protocolVersion: options.server.protocolVersion,
    pid: process.pid,
    epoch: options.server.observations.epoch,
    startedAt: new Date().toISOString(),
    transport,
    ...(options.token === undefined ? {} : { token: options.token }),
  });

  const closeListener = async () => {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    await removeSocket?.();
  };
  try {
    await writeServiceRecord(serviceFilePath, record);
  } catch (error) {
    await closeListener();
    throw error;
  }
  const client = createServiceFetch(transport);

  let closed = false;
  const started = Object.freeze({
    status: "started" as const,
    record,
    serviceFilePath,
    fetch: client.fetch,
    baseUrl: client.baseUrl,
    async close() {
      if (closed) return;
      closed = true;
      if (localLeaders.get(serviceFilePath) === started) localLeaders.delete(serviceFilePath);
      await closeListener();
      // A successor holding the lock will observe the closed listener and
      // replace the old record. Avoid waiting on it during an eviction hook.
      const unlock = await tryServiceLock(lockPath);
      if (unlock) {
        try {
          await removeServiceRecordIfOwned(serviceFilePath, record.pid, record);
        } finally {
          await unlock();
        }
      }
    },
  });
  localLeaders.set(serviceFilePath, started);
  return started;
}

/** Discover a healthy running daemon from XDG `service.json` without starting one. */
export async function discoverLocalDaemon(
  app: string,
  options: Readonly<{ serviceFilePath?: string; timeoutMs?: number }> = {},
): Promise<
  | Readonly<{
      record: ServiceRecord;
      health: HarnessHealth;
      fetch: ServerFetch;
      baseUrl: string;
    }>
  | null
> {
  const serviceFilePath = options.serviceFilePath ?? resolveServiceFilePath(app);
  const record = await readServiceRecord(serviceFilePath);
  if (!record || record.app !== app || !isProcessAlive(record.pid)) return null;
  const health = await probeServiceHealth(record, options.timeoutMs);
  if (!health) return null;
  const client = createServiceFetch(record.transport);
  return Object.freeze({
    record,
    health,
    fetch: client.fetch,
    baseUrl: client.baseUrl,
  });
}

export type ConnectLocalDaemonOptions = Readonly<{
  serviceFilePath?: string;
  timeoutMs?: number;
}> &
  Omit<HarnessClientOptions, "app" | "fetch" | "baseUrl">;

export type ConnectedLocalDaemon = Readonly<{
  record: ServiceRecord;
  health: HarnessHealth;
  fetch: ServerFetch;
  baseUrl: string;
  client: HarnessClient;
}>;

/**
 * Discover a healthy running local daemon and return a ready `HarnessClient`
 * wired with its `fetch`, `baseUrl`, and discovered `token` (unless overridden).
 */
export async function connectLocalDaemon(
  app: string,
  options: ConnectLocalDaemonOptions = {},
): Promise<ConnectedLocalDaemon | null> {
  const { serviceFilePath, timeoutMs, token, ...clientRest } = options;
  const discovered = await discoverLocalDaemon(app, { serviceFilePath, timeoutMs });
  if (!discovered) return null;
  const resolvedToken = token ?? discovered.record.token;
  const client = createHarnessClient({
    app,
    fetch: discovered.fetch,
    baseUrl: discovered.baseUrl,
    ...(resolvedToken === undefined ? {} : { token: resolvedToken }),
    ...clientRest,
  });
  return Object.freeze({
    ...discovered,
    client,
  });
}

export type EnsureLocalDaemonOptions = StartLocalDaemonOptions &
  Readonly<{
    clientOptions?: Omit<HarnessClientOptions, "app" | "fetch" | "baseUrl" | "token">;
  }>;

export type EnsuredLocalDaemon = StartedLocalDaemon &
  Readonly<{
    client: HarnessClient;
  }>;

/**
 * Reuse an existing healthy local daemon or start a new one, always returning a
 * ready `HarnessClient` bound to the active leader.
 */
export async function ensureLocalDaemon(
  options: EnsureLocalDaemonOptions,
): Promise<EnsuredLocalDaemon> {
  const { clientOptions, ...startOptions } = options;
  const started = await startLocalDaemon(startOptions);
  const resolvedToken = started.record.token ?? options.token;
  const client = createHarnessClient({
    app: options.server.app,
    fetch: started.fetch,
    baseUrl: started.baseUrl,
    ...(resolvedToken === undefined ? {} : { token: resolvedToken }),
    ...clientOptions,
  });
  return Object.freeze({
    ...started,
    client,
  });
}

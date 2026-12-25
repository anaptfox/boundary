import { Agent, request as httpRequest, type RequestOptions } from "node:http";
import { Readable, type Duplex } from "node:stream";
import type { ServerFetch } from "../core/message-port";

export class CarrierTransportError extends Error {
  readonly code: string;
  readonly dispatched: boolean;
  override readonly cause?: unknown;

  constructor(code: string, dispatched: boolean, cause?: unknown) {
    super(dispatched ? "The carrier response was lost." : "The carrier could not dispatch the request.", { cause });
    this.name = "CarrierTransportError";
    this.code = code;
    this.dispatched = dispatched;
    this.cause = cause;
  }
}

export type DuplexCarrierFetchOptions = Readonly<{
  /** Dial the carrier chosen by the host. The resolved connection may be paused. */
  connect(signal: AbortSignal): Promise<Duplex>;
  /** Deadline through the full response, or through headers for an event stream. */
  deadlineMs?: number;
  maxResponseBytes?: number;
  /** Optional HTTP authority override. The input Request supplies the path and query. */
  baseUrl?: string;
}>;

export type DuplexCarrierFetch = Readonly<{ fetch: ServerFetch; close(): void }>;

// ClientRequest consumes its `signal` before passing options to the Agent.
const dialSignal = Symbol("carrier dial signal");
type CarrierRequestOptions = RequestOptions & { [dialSignal]?: AbortSignal };

function startDeadline(ms: number, expire: () => void): () => void {
  const maximumTimerDelay = 2_147_483_647;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (remaining: number) => {
    if (remaining <= maximumTimerDelay) timer = setTimeout(expire, remaining);
    else timer = setTimeout(() => schedule(remaining - maximumTimerDelay), maximumTimerDelay);
  };
  schedule(ms);
  return () => clearTimeout(timer);
}

function splitOutsideQuotes(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuotes && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "\"") {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === delimiter) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (inQuotes) return [];
  parts.push(current);
  return parts;
}

function acceptsEventStream(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;
  for (const rawRange of splitOutsideQuotes(acceptHeader, ",")) {
    const parts = splitOutsideQuotes(rawRange, ";").map((part) => part.trim()).filter(Boolean);
    const mediaType = parts[0]?.toLowerCase();
    if (mediaType !== "text/event-stream") continue;
    let q = 1;
    let validQ = true;
    for (const param of parts.slice(1)) {
      const eq = param.indexOf("=");
      if (eq < 0) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key !== "q") continue;
      const parsed = Number(param.slice(eq + 1).trim());
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        validQ = false;
        break;
      }
      q = parsed;
    }
    if (validQ && q > 0) return true;
  }
  return false;
}

/** Carry HTTP over a host-supplied Duplex, with one dispatch attempt per request. */
export function createDuplexCarrierFetch(options: DuplexCarrierFetchOptions): DuplexCarrierFetch {
  const { connect } = options;
  if (typeof connect !== "function") throw new TypeError("Carrier connect must be a function.");
  const deadlineMs = options.deadlineMs ?? 35_000;
  const maxResponseBytes = options.maxResponseBytes ?? 4 * 1024 * 1024;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 ||
      !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
    throw new TypeError("Carrier limits must be positive safe integers.");
  }
  const baseUrl = options.baseUrl === undefined ? undefined : new URL(options.baseUrl);
  if (baseUrl && ((baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") ||
      baseUrl.username || baseUrl.password)) {
    throw new TypeError("Carrier baseUrl must be an HTTP(S) URL without credentials.");
  }

  const agent = new Agent({ keepAlive: false });
  const active = new Set<AbortController>();
  let closed = false;

  agent.createConnection = (connectionOptions, callback) => {
    const signal = (connectionOptions as CarrierRequestOptions)[dialSignal];
    if (!callback || !signal) throw new Error("Carrier connection requires a request signal.");
    let completed = false;
    const finish = (socket?: Duplex) => {
      if (completed) {
        socket?.destroy();
        return;
      }
      completed = true;
      signal.removeEventListener("abort", abort);
      if (socket) {
        socket.resume();
        callback(null, socket);
      } else {
        callback(new Error("Carrier connection failed."), undefined as never);
      }
    };
    const abort = () => finish();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else {
      void Promise.resolve().then(() => {
        signal.throwIfAborted();
        return connect(signal);
      }).then(finish, () => finish());
    }
    return undefined;
  };

  const fetch: ServerFetch = async (request) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    let dispatched = false;
    const lost = () => new CarrierTransportError(
      dispatched ? "CARRIER_RESPONSE_LOST" : "CARRIER_UNAVAILABLE",
      dispatched,
    );
    if (closed || request.signal.aborted) throw lost();
    active.add(controller);
    request.signal.addEventListener("abort", abort, { once: true });
    const cancelDeadline = startDeadline(deadlineMs, abort);
    const cleanup = () => {
      cancelDeadline();
      active.delete(controller);
      request.signal.removeEventListener("abort", abort);
    };

    try {
      const url = new URL(request.url);
      const authority = baseUrl ?? url;
      const headers = Object.fromEntries(request.headers.entries());
      const body = request.body && new Uint8Array(await new Response(
        request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: controller.signal }),
      ).arrayBuffer());
      controller.signal.throwIfAborted();
      delete headers["transfer-encoding"];
      delete headers["content-length"];
      headers.host ??= authority.host;
      if (body) headers["content-length"] = String(body.byteLength);
      const requestOptions: CarrierRequestOptions = {
        agent,
        signal: controller.signal,
        [dialSignal]: controller.signal,
        hostname: authority.hostname,
        port: authority.port || (authority.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: request.method,
        headers,
      };

      return await new Promise<Response>((resolve, reject) => {
        const fail = () => reject(lost());
        let receivedResponse = false;
        const req = httpRequest(requestOptions, (res) => {
          receivedResponse = true;
          // Response headers prove dispatch even if they reached us before `finish`.
          dispatched = true;
          res.once("error", fail);
          res.once("close", () => {
            if (!res.complete) fail();
          });
          const status = res.statusCode ?? 500;
          const responseHeaders = new Headers();
          const respond = (body: BodyInit | null) => {
            try {
              resolve(new Response(body, { status, headers: responseHeaders }));
            } catch {
              fail();
              res.destroy();
            }
          };
          try {
            for (const [name, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) {
                for (const item of value) responseHeaders.append(name, item);
              } else if (value !== undefined) responseHeaders.set(name, value);
            }
          } catch {
            fail();
            res.destroy();
            return;
          }

          const empty = request.method === "HEAD" || status === 204 || status === 205 || status === 304;
          const wantsEventStream =
            request.method === "GET" && acceptsEventStream(request.headers.get("accept"));
          const isEventStream =
            wantsEventStream &&
            status >= 200 &&
            status < 300 &&
            !empty &&
            responseHeaders.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/event-stream";
          if (isEventStream) {
            cancelDeadline();
            const rawStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
            const rawReader = rawStream.getReader();
            const safeStream = new ReadableStream<Uint8Array>({
              async pull(streamController) {
                try {
                  const chunk = await rawReader.read();
                  if (chunk.done) streamController.close();
                  else streamController.enqueue(chunk.value);
                } catch {
                  streamController.error(new CarrierTransportError("CARRIER_STREAM_LOST", true));
                }
              },
              cancel() {
                res.destroy();
                return rawReader.cancel().catch(() => undefined);
              },
            });
            respond(safeStream);
            return;
          }

          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (bytes > maxResponseBytes) {
              fail();
              res.destroy();
            } else if (!empty) chunks.push(chunk);
          });
          res.once("end", () => {
            if (res.complete) respond(empty ? null : Buffer.concat(chunks));
            else fail();
          });
        });
        req.once("socket", (sock) => {
          if (!sock.connecting) dispatched = true;
          else sock.once("connect", () => { dispatched = true; });
        });
        req.once("finish", () => { dispatched = true; });
        req.once("error", fail);
        req.once("close", () => {
          cleanup();
          if (!receivedResponse) fail();
        });
        req.end(body ?? undefined);
      });
    } catch (error) {
      cleanup();
      throw error instanceof CarrierTransportError ? error : lost();
    }
  };

  return Object.freeze({
    fetch,
    close() {
      if (closed) return;
      closed = true;
      for (const controller of active) controller.abort();
      agent.destroy();
    },
  });
}

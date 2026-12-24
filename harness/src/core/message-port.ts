import { createRequestId } from "./envelopes";

/** Structural subset of Web/Electron/Node MessagePort so this module stays portable. */
export type PortableMessagePort = Readonly<{
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  start?: () => void;
}>;

export type ServerFetch = (request: Request) => Promise<Response>;

type PortRequestMessage = Readonly<{
  kind: "boundary.harness.fetch.request";
  id: string;
  url: string;
  method: string;
  headers: readonly (readonly [string, string])[];
  body?: Uint8Array;
}>;

type PortResponseMessage = Readonly<{
  kind: "boundary.harness.fetch.response";
  id: string;
  status: number;
  headers: readonly (readonly [string, string])[];
  body: Uint8Array;
}>;

function isPortRequest(value: unknown): value is PortRequestMessage {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "boundary.harness.fetch.request" &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { url?: unknown }).url === "string"
  );
}

function isPortResponse(value: unknown): value is PortResponseMessage {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "boundary.harness.fetch.response" &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { status?: unknown }).status === "number"
  );
}

/**
 * Host side of a single-MessagePort bridge (for Electron preload/renderer,
 * Web Workers, or sandboxed embeds) forwarding requests into one `ServerFetch`.
 */
export function bindMessagePortFetch(
  port: PortableMessagePort,
  serverFetch: ServerFetch,
  options: Readonly<{
    validateRequest?: (request: Request) => boolean | Promise<boolean>;
  }> = {},
): () => void {
  const pending = new Map<string, AbortController>();
  const onMessage = async (event: { readonly data: unknown }) => {
    const msg = event.data;
    if (typeof msg === "object" && msg && "kind" in msg && msg.kind === "boundary.harness.fetch.cancel" &&
        "id" in msg && typeof msg.id === "string") {
      pending.get(msg.id)?.abort();
      return;
    }
    if (!isPortRequest(msg) || pending.has(msg.id)) return;
    const controller = new AbortController();
    pending.set(msg.id, controller);
    try {
      const headers = new Headers();
      for (const [key, value] of msg.headers) {
        headers.append(key, value);
      }
      const hasBody =
        msg.body !== undefined && msg.method !== "GET" && msg.method !== "HEAD";
      const bodyBuffer = hasBody && msg.body ? msg.body.slice().buffer : undefined;
      const request = new Request(msg.url, {
        method: msg.method,
        signal: controller.signal,
        headers,
        ...(bodyBuffer === undefined ? {} : { body: bodyBuffer }),
      });

      if (options.validateRequest && !(await options.validateRequest(request))) {
        port.postMessage({
          kind: "boundary.harness.fetch.response",
          id: msg.id,
          status: 403,
          headers: [["content-type", "text/plain; charset=utf-8"]],
          body: new TextEncoder().encode("Forbidden"),
        } satisfies PortResponseMessage);
        return;
      }

      if (controller.signal.aborted) return;
      const response = await serverFetch(request);
      // A buffered request/response channel cannot finish an open event stream.
      if (controller.signal.aborted || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/event-stream") {
        void response.body?.cancel().catch(() => {});
        if (controller.signal.aborted) return;
        port.postMessage({
          kind: "boundary.harness.fetch.response", id: msg.id, status: 501,
          headers: [["content-type", "application/json"]],
          body: new TextEncoder().encode(JSON.stringify({ ok: false, error: { code: "PORT_STREAM_UNSUPPORTED" } })),
        } satisfies PortResponseMessage);
        return;
      }
      const body = new Uint8Array(await response.arrayBuffer());
      if (controller.signal.aborted) return;
      const responseHeaders: Array<[string, string]> = [];
      response.headers.forEach((value, key) => {
        responseHeaders.push([key, value]);
      });
      port.postMessage({
        kind: "boundary.harness.fetch.response",
        id: msg.id,
        status: response.status,
        headers: responseHeaders,
        body,
      } satisfies PortResponseMessage);
    } catch {
      if (controller.signal.aborted) return;
      port.postMessage({
        kind: "boundary.harness.fetch.response",
        id: msg.id,
        status: 500,
        headers: [["content-type", "application/json; charset=utf-8"]],
        body: new TextEncoder().encode(JSON.stringify({ ok: false, error: { code: "PORT_DISPATCH_FAILED" } })),
      } satisfies PortResponseMessage);
    } finally {
      pending.delete(msg.id);
    }
  };

  port.addEventListener("message", onMessage);
  port.start?.();
  const unbind = () => {
    port.removeEventListener("message", onMessage);
    if (port instanceof EventTarget) port.removeEventListener("close", unbind);
    for (const controller of pending.values()) controller.abort();
    pending.clear();
  };
  if (port instanceof EventTarget) port.addEventListener("close", unbind);
  return unbind;
}

/**
 * Client side of a single-MessagePort bridge exposing a standard `ServerFetch`
 * so `createHarnessClient` works identically over Electron MessagePort IPC.
 */
export function createMessagePortFetch(
  port: PortableMessagePort,
  options: Readonly<{ baseUrl?: string; timeoutMs?: number }> = {},
): Readonly<{ fetch: ServerFetch; dispose: () => void }> {
  const baseUrl = options.baseUrl ?? "http://harness.local";
  const timeoutMs = options.timeoutMs ?? 30_000;
  let disposed = false;
  const inflight = new Map<string, {
    finish: (response: PortResponseMessage) => void;
    cancel: (reason: unknown) => void;
  }>();

  const onMessage = ({ data }: { readonly data: unknown }) => {
    if (isPortResponse(data)) inflight.get(data.id)?.finish(data);
  };
  function dispose() {
    if (disposed) return;
    disposed = true;
    port.removeEventListener("message", onMessage);
    if (port instanceof EventTarget) port.removeEventListener("close", dispose);
    for (const pending of inflight.values()) pending.cancel(new Error("MessagePort fetch bridge disposed"));
  }
  port.addEventListener("message", onMessage);
  if (port instanceof EventTarget) port.addEventListener("close", dispose);
  port.start?.();

  const portFetch: ServerFetch = async request => {
    const { signal, method } = request;
    signal.throwIfAborted();
    const id = createRequestId("port");
    const url = new URL(request.url, baseUrl).toString();
    const headers: Array<[string, string]> = [];
    request.headers.forEach((value, key) => headers.push([key, value]));
    const body = method === "GET" || method === "HEAD" ? undefined : new Uint8Array(await request.arrayBuffer());
    signal.throwIfAborted();
    if (disposed) throw new Error("MessagePort fetch bridge disposed");

    return new Promise<Response>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      function cleanup() {
        inflight.delete(id);
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      }
      function cancel(reason: unknown) {
        cleanup();
        try {
          port.postMessage({ kind: "boundary.harness.fetch.cancel", id });
        } catch {
          // A disconnected port cannot receive cancellation.
        }
        reject(reason);
      }
      function onAbort() { cancel(signal.reason); }
      if (timeoutMs > 0) timer = setTimeout(() => {
        cancel(new Error(`MessagePort fetch timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      inflight.set(id, {
        cancel,
        finish(msg) {
          cleanup();
          try {
            const headers = new Headers();
            for (const [key, value] of msg.headers) headers.append(key, value);
            const empty = method === "HEAD" || [204, 205, 304].includes(msg.status);
            resolve(new Response(empty ? null : msg.body.slice().buffer, { status: msg.status, headers }));
          } catch (error) { reject(error); }
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        port.postMessage({
          kind: "boundary.harness.fetch.request", id, url, method, headers,
          ...(body === undefined ? {} : { body }),
        } satisfies PortRequestMessage);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  };
  return Object.freeze({ fetch: portFetch, dispose });
}

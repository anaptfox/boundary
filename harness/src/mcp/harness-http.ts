import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { locationHeaderName } from "../core/capabilities";
import type { BoundaryMcpHttpOptions } from "./binding";
import { createHarnessMcpServer, type HarnessMcpSurfaceOptions } from "./harness";

export type CreateHarnessMcpHandlerOptions = HarnessMcpSurfaceOptions &
  Readonly<{
    /** Serve one location. Omit it to use the location header on each request. */
    location?: string;
    /** Other request headers the server's access resolvers read, such as `cookie`. */
    forwardHeaders?: readonly string[];
  }>;

/**
 * Serve MCP `2026-07-28` over HTTP to any number of callers. Each request's
 * credentials go to the Harness server, whose `access` decides which tools that
 * caller sees and can call. A refused caller gets the server's refusal.
 */
export function createHarnessMcpHandler(
  options: CreateHarnessMcpHandlerOptions,
  handlerOptions?: BoundaryMcpHttpOptions,
): McpHttpHandler {
  const { location, forwardHeaders = [], ...surface } = options;
  const source = options.server ?? options;
  // `origin` goes too, so the server's `allowedOrigins` still applies to browsers.
  const forwarded = ["authorization", "origin", locationHeaderName(source.app), ...forwardHeaders];
  const refusals = new WeakMap<Request, Response>();

  const handler = createMcpHandler(async ({ requestInfo }) => {
    if (!requestInfo) throw new TypeError("createHarnessMcpHandler serves HTTP requests only");
    const headers = new Headers();
    for (const name of forwarded) {
      const value = requestInfo.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const { server: _server, app: _app, fetch: _fetch, ...rest } = surface;
    let starting = true;
    return createHarnessMcpServer({
      ...rest,
      app: source.app,
      async fetch(request) {
        const response = await source.fetch(request);
        // Keep the refusal: a failed factory would otherwise reach the caller as a bare 500.
        if (starting && response.status >= 400 && response.status < 500 && response.status !== 404) {
          refusals.set(requestInfo, response.clone());
        }
        return response;
      },
      headers,
      ...(location === undefined ? {} : { location }),
      signal: requestInfo.signal,
    }).finally(() => { starting = false; });
  }, { ...handlerOptions, legacy: "reject" });

  return {
    ...handler,
    async fetch(request, requestOptions) {
      const response = await handler.fetch(request, requestOptions);
      const refusal = refusals.get(request);
      if (!refusal) return response;
      await response.body?.cancel();
      const headers = new Headers(refusal.headers);
      if (refusal.status === 401 && !headers.has("www-authenticate")) headers.set("www-authenticate", "Bearer");
      return new Response(refusal.body, { status: refusal.status, headers });
    },
  };
}

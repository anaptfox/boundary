import { createProtocolHandler } from "@foxworth/boundary/http";
import { demoContextFromCookie, type DemoContext } from "./context";
import { binding } from "./boundary";
import { tracedContext } from "./activity";

export function browserAgentContextFromRequest(request: Request): DemoContext {
  if (request.method !== "GET") {
    const origin = request.headers.get("origin");
    const requestUrl = new URL(request.url);
    const publicHost = request.headers.get("host") ?? requestUrl.host;
    const requestOrigin = `${requestUrl.protocol}//${publicHost}`;
    if (!origin || new URL(origin).origin !== requestOrigin) {
      throw new Error("same-origin browser request required");
    }
  }
  const context = tracedContext(
    // The browser route uses the signed-in demo session and never accepts an
    // agent identity from the browser payload.
    demoContextFromCookie(request.headers.get("cookie")),
    "webmcp",
  );
  return Object.freeze({
    ...context,
    delegation: Object.freeze({
      executor: "folio-webmcp-editor",
      delegator: context.session,
      workspace: "folio",
      mayDraft: context.canEdit,
    }),
  });
}

export const agentBoundaryHandler = createProtocolHandler({
  binding,
  path: "/api/agent-boundary",
  context: (request) => browserAgentContextFromRequest(request),
});

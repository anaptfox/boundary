import { createMcpHandler, tool } from "@foxworth/boundary/harness/mcp";
import { type DemoContext } from "./context";
import { requireBearerAuth, requireScopes, type AuthInfo, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { binding, projection, readBinding, readProjection } from "./boundary";

function agentContextFromAuth(info: AuthInfo): DemoContext {
  return Object.freeze({
    session: "alice",
    documentId: "doc-1",
    canEdit: true,
    delegation: Object.freeze({
      executor: info.clientId,
      delegator: "alice",
      workspace: typeof info.extra?.workspace === "string" ? info.extra.workspace : "",
      mayDraft: info.scopes.includes("folio:draft"),
    }),
  });
}

// Two surfaces, two Bindings. A credential that may only read is connected
// to a Binding of the read Projection, where `saveDraft` does not exist; it is
// not shown the full surface with some tools filtered out. Narrowing is done
// where it is enforced.
const readMcpHandler = createMcpHandler({
  name: "folio",
  version: "1.0.0",
  binding: readBinding,
  context: ({ extra }) => {
    const info = extra.http?.authInfo;
    if (!info) throw new Error("verified MCP identity unavailable");
    return agentContextFromAuth(info);
  },
  tools: [
    tool(readProjection.handles.get, { name: "getDocument" }),
    tool(readProjection.handles.publicationStatus, { name: "publicationStatus" }),
  ],
});

const draftMcpHandler = createMcpHandler({
  name: "folio",
  version: "1.0.0",
  binding,
  context: ({ extra }) => {
    const info = extra.http?.authInfo;
    if (!info) throw new Error("verified MCP identity unavailable");
    return agentContextFromAuth(info);
  },
  tools: [
    tool(projection.handles.get, { name: "getDocument" }),
    tool(projection.handles.publicationStatus, { name: "publicationStatus" }),
    tool(projection.handles.save, { name: "saveDraft", scopeChallenge: requireScopes("folio:draft") }),
    // This is request-only. It creates a proposal and never exposes Control
    // administration or publication approval.
    tool(projection.handles.publish, { mode: "request", name: "requestPublish", scopeChallenge: requireScopes("folio:draft") }),
  ],
});

/** Authentication belongs to the host, before selecting a narrower Binding. */
export function createFolioMcpEntry(verifier: OAuthTokenVerifier, resource: URL) {
  const authenticate = requireBearerAuth({ verifier, expectedResource: resource, requiredScopes: ["folio:read"] });
  return {
    async fetch(request: Request): Promise<Response> {
      const info = await authenticate(request);
      if (info instanceof Response) return info;
      const handler = info.scopes.includes("folio:draft") ? draftMcpHandler : readMcpHandler;
      return handler.fetch(request, { authInfo: info });
    },
    async close() { await Promise.all([readMcpHandler.close(), draftMcpHandler.close()]); },
  };
}

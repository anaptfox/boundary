import { afterEach, describe, expect, it } from "vitest";
import "./helpers/folio-environment";
import { createProjectionClient, handlesFromBinding } from "../../packages/callers/client/client";
import { fetchTransport } from "../../packages/adapters/http/protocol";
import { registerWebMcpTransport, type ModelContextPort, type ModelContextTool } from "../../packages/callers/webmcp";
import { webMcpTool } from "../../packages/callers/webmcp";

const { agentBoundaryHandler } = await import("../../examples/apps/typescript/document-workspace/lib/agent-entry");
const { POST: agentBoundaryPOST } = await import("../../examples/apps/typescript/document-workspace/app/api/agent-boundary/[...path]/route");

describe("Folio browser agent entry", () => {
  const registrations: Array<{ dispose(): void }> = [];

  afterEach(() => {
    for (const registration of registrations.splice(0)) registration.dispose();
  });

  it("rejects a forged cross-origin request before protocol validation", async () => {
    const response = await agentBoundaryPOST(new Request("https://localhost/api/agent-boundary/invoke", {
      method: "POST",
      headers: { cookie: "boundary_demo_session=alice", origin: "https://foreign.invalid", host: "folio.test" },
      body: "{}",
    }));
    expect(response.status).toBe(403);
  });

  it("hydrates browser handles over same-origin protocol and registers a disposable WebMCP port", async () => {
    const browserFetch = (input: RequestInfo | URL, init?: RequestInit) => agentBoundaryHandler(new Request(input, {
      ...init,
      headers: { ...init?.headers, cookie: "boundary_demo_session=alice", origin: "https://folio.test", host: "folio.test" },
    }));
    const client = createProjectionClient(fetchTransport({ baseUrl: "https://folio.test/api/agent-boundary", fetch: browserFetch }));
    const handles = await handlesFromBinding(client);
    expect(Object.keys(handles)).toEqual(["get", "publicationStatus", "publish", "save"]);

    const registered = new Map<string, ModelContextTool>();
    const port: ModelContextPort = { async registerTool(tool) { registered.set(tool.name, tool); } };
    const registration = await registerWebMcpTransport({
      modelContext: port,
      transport: fetchTransport({ baseUrl: "https://folio.test/api/agent-boundary", fetch: browserFetch }),
      tools: [
        webMcpTool(handles.get!, { mode: "direct", name: "getDocument" }),
        webMcpTool(handles.save!, { mode: "direct", name: "saveDraft" }),
        webMcpTool(handles.publish!, { mode: "request", name: "requestPublish" }),
      ],
    });
    registrations.push(registration);
    expect([...registered.keys()]).toEqual(["getDocument", "saveDraft", "requestPublish"]);
    registration.dispose();
  });
});

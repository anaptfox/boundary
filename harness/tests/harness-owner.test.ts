import { describe, expect, it, vi } from "vitest";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { createHarnessServer, createTokenOwnerAuth } from "../src/core";
import { authenticatedOwner, trustedLocalOwner } from "./helpers/owner";

const whoAmI = defineInteraction({
  id: "owner.whoami",
  input: b.object({}),
  output: b.object({ principal: b.string() }),
  reads: [],
  changes: [],
});

function server(owner: Parameters<typeof createHarnessServer>[0]["owner"]) {
  const host = createHost(
    { whoAmI },
    {
      installationId: "installation:harness:owner",
      realizationVersion: "1",
      handlers: {
        whoAmI: (_input, context: { principal: string }) => ({ principal: context.principal }),
      },
      callers: { main: { direct: ["whoAmI"], admit: () => true } },
    },
  );
  return createHarnessServer({
    app: "owner-test",
    version: "1",
    binding: host.bindings.main,
    owner,
    context: (info) => ({
      principal: info.caller.kind === "owner" ? info.caller.principal : info.caller.kind,
    }),
  });
}

describe("explicit Harness owner identity", () => {
  it("requires authenticated owner identity and forwards the principal", async () => {
    const harness = server(authenticatedOwner(createTokenOwnerAuth("owner-secret", "test-owner")));
    const denied = await harness.fetch(new Request("http://harness.local/invoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "owner.whoami", input: {} }),
    }));
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });

    const authorized = await harness.fetch(new Request("http://harness.local/invoke", {
      method: "POST",
      headers: { authorization: "Bearer owner-secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "owner.whoami", input: {} }),
    }));
    expect(await authorized.json()).toMatchObject({
      ok: true,
      value: { principal: "test-owner" },
    });
  });

  it("allows trusted-local embedding only when explicitly selected", async () => {
    const harness = server(trustedLocalOwner("desktop-process"));
    const response = await harness.fetch(new Request("http://harness.local/invoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "owner.whoami", input: {} }),
    }));
    expect(await response.json()).toMatchObject({
      ok: true,
      value: { principal: "desktop-process" },
    });
  });

  it("fails closed when an authenticator returns an empty identity", async () => {
    const harness = server(authenticatedOwner(() => ({ principal: "  " })));
    const response = await harness.fetch(new Request("http://harness.local/invoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "owner.whoami", input: {} }),
    }));
    expect(response.status).toBe(401);
  });

  it("refuses an unrecognized owner policy without calling its authenticator", async () => {
    const authenticate = vi.fn(() => ({ principal: "owner" }));
    const harness = server({
      mode: "invalid",
      authenticate,
    } as unknown as Parameters<typeof server>[0]);
    const result = await harness.createClient().invoke("owner.whoami", {});
    expect(result).toMatchObject({
      ok: false, delivery: "not_started", error: { code: "UNAUTHORIZED" },
    });
    expect(authenticate).not.toHaveBeenCalled();
  });
});

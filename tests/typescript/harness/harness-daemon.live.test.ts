import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { createHarnessClient, createHarnessServer, trustedLocalAccess } from "../../../packages/harness/core/index";
import { discoverLocalDaemon, startLocalDaemon } from "../../../packages/harness/node/index";

const ping = defineInteraction({
  id: "live.ping",
  input: b.object({ name: b.string() }),
  output: b.object({ greeting: b.string(), location: b.string() }),
  reads: [],
  changes: [],
});

function buildServer(version: string) {
  const host = createHost(
    { ping },
    {
      installationId: `installation:live:${version}`,
      realizationVersion: "1",
      handlers: {
        ping: (input, ctx: { location: string }) => ({
          greeting: `hello ${input.name} from ${version}`,
          location: ctx.location,
        }),
      },
      callers: { main: { direct: ["ping"], admit: () => true } },
    },
  );
  return createHarnessServer({
    app: "live-harness-test",
    version,
    binding: host.bindings.main,
    access: trustedLocalAccess("daemon-owner"),
    context: (info) => ({ location: info.location ?? "none" }),
  });
}

describe("Boundary Harness live local daemon (TCP loopback & Unix socket)", () => {
  it("runs a warm TCP daemon, discovers it via XDG service.json, and refuses older-version eviction", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "boundary-live-tcp-"));
    try {
      const serverV2 = buildServer("0.2.0");
      const started = await startLocalDaemon({
        server: serverV2,
        stateDir,
        transport: "tcp",
      });
      expect(started.status).toBe("started");
      if (started.status !== "started") throw new Error("expected started");

      try {
        const discovered = await discoverLocalDaemon("live-harness-test", {
          serviceFilePath: started.serviceFilePath,
        });
        expect(discovered?.health.version).toBe("0.2.0");

        const client = createHarnessClient({
          app: "live-harness-test",
          fetch: discovered!.fetch,
          baseUrl: discovered!.baseUrl,
          location: "/workspace/one",
        });
        const res = await client.invoke<{ greeting: string; location: string }>("live.ping", {
          name: "world",
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.value).toEqual({
            greeting: "hello world from 0.2.0",
            location: "/workspace/one",
          });
        }

        // Older contender must NOT evict live newer leader.
        const olderAttempt = await startLocalDaemon({
          server: buildServer("0.1.0"),
          stateDir,
          transport: "tcp",
        });
        expect(olderAttempt.status).toBe("existing");
        if (olderAttempt.status === "existing") {
          expect(olderAttempt.decision.reason).toBe("newer_leader_running");
        }
      } finally {
        await started.close();
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("runs a warm mode-0600 Unix-socket daemon with RPC + SSE streaming", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "bh-unix-"));
    try {
      const server = buildServer("0.3.0");
      const started = await startLocalDaemon({
        server,
        stateDir,
        transport: "unix",
      });
      expect(started.status).toBe("started");
      if (started.status !== "started") throw new Error("expected started");

      try {
        const client = createHarnessClient({
          app: "live-harness-test",
          fetch: started.fetch,
          baseUrl: started.baseUrl,
          location: "/workspace/unix",
        });

        const res = await client.invoke<{ greeting: string; location: string }>("live.ping", {
          name: "socket",
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.value).toEqual({
            greeting: "hello socket from 0.3.0",
            location: "/workspace/unix",
          });
        }

        // Verify live SSE over Unix domain socket.
        const ac = new AbortController();
        const sse = await client.openEventStream({ signal: ac.signal });
        expect(sse.status).toBe(200);
        const reader = sse.body!.getReader();
        const decoder = new TextDecoder();
        const first = decoder.decode((await reader.read()).value);
        expect(first).toContain("event: ready");

        server.observations.publish("fs.changed", { file: "scene.media.ts" }, { location: "/workspace/unix" });
        const second = decoder.decode((await reader.read()).value);
        expect(second).toContain("event: fs.changed");
        ac.abort();
        await reader.cancel();
      } finally {
        await started.close();
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

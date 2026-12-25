import { createHost } from "@foxworth/boundary";
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createHarnessServer, trustedLocalAccess } from "../../../packages/harness/core";
import { discoverLocalDaemon, startLocalDaemon, writeServiceRecord } from "../../../packages/harness/node";
import type { StartedLocalDaemon } from "../../../packages/harness/node";

const app = "harness-daemon-ownership";

function server(version = "0.1.0") {
  const host = createHost({}, {
    installationId: `installation:daemon-ownership:${version}`,
    realizationVersion: "1",
    handlers: {},
    callers: { main: { direct: [], admit: () => true } },
  });
  return createHarnessServer({
    app,
    version,
    binding: host.bindings.main,
    access: trustedLocalAccess("daemon-owner"),
    context: () => undefined,
  });
}

async function status(daemon: StartedLocalDaemon): Promise<number> {
  return (await daemon.fetch(new Request(`${daemon.baseUrl}/health`))).status;
}

describe("local daemon ownership", () => {
  it.each(["tcp", "unix"] as const)("elects one cold-start %s listener and reuses it", async (transport) => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "h-leader-"));
    const handles: StartedLocalDaemon[] = [];
    try {
      const results = await Promise.allSettled(Array.from({ length: 3 }, async () => {
        const daemon = await startLocalDaemon({ server: server(), transport, stateDir });
        handles.push(daemon);
        return daemon;
      }));
      expect(results.every(({ status: outcome }) => outcome === "fulfilled")).toBe(true);
      expect(handles.map((handle) => handle.status).sort()).toEqual(["existing", "existing", "started"]);
      expect(new Set(handles.map((handle) => handle.record.epoch)).size).toBe(1);
      expect(await Promise.all(handles.map(status))).toEqual([200, 200, 200]);
      expect((await discoverLocalDaemon(app, { serviceFilePath: handles[0]!.serviceFilePath }))?.health.epoch)
        .toBe(handles[0]!.record.epoch);
    } finally {
      await Promise.all(handles.map((handle) => handle.status === "started" && handle.close()));
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("refuses a mismatched live instance and preserves the replacement record on close", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "h-record-"));
    try {
      const daemon = await startLocalDaemon({ server: server(), stateDir });
      if (daemon.status !== "started") throw new Error("expected first daemon");
      try {
        await writeServiceRecord(daemon.serviceFilePath, { ...daemon.record, epoch: "different-instance" });
        expect(await discoverLocalDaemon(app, { serviceFilePath: daemon.serviceFilePath })).toBeNull();
        await expect(startLocalDaemon({ server: server(), stateDir })).rejects.toMatchObject({ code: "EADDRINUSE" });
      } finally {
        await daemon.close();
      }
      expect(JSON.parse(await readFile(daemon.serviceFilePath, "utf8")).epoch).toBe("different-instance");
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("preserves a replacement socket when an older server closes", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "h-socket-"));
    const socketPath = path.join(stateDir, "daemon.sock");
    try {
      const first = await startLocalDaemon({ server: server(), stateDir, transport: "unix", socketPath });
      if (first.status !== "started") throw new Error("expected first daemon");
      try {
        const options = {
          server: server(),
          stateDir,
          transport: "unix" as const,
          socketPath,
          serviceFilePath: path.join(stateDir, "successor.json"),
        };
        await expect(startLocalDaemon(options)).rejects.toMatchObject({ code: "EADDRINUSE" });
        await unlink(socketPath);
        const second = await startLocalDaemon(options);
        if (second.status !== "started") throw new Error("expected successor daemon");
        try {
          await first.close();
          expect(await status(second)).toBe(200);
          expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
        } finally {
          await second.close();
        }
      } finally {
        await first.close();
      }
      await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
      await writeFile(socketPath, "existing file");
      await expect(startLocalDaemon({ server: server(), stateDir, transport: "unix", socketPath }))
        .rejects.toMatchObject({ code: "EEXIST" });
      expect(await readFile(socketPath, "utf8")).toBe("existing file");
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("releases an older listener before publishing an in-process upgrade", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "h-upgrade-"));
    try {
      const first = await startLocalDaemon({ server: server(), stateDir, transport: "unix" });
      if (first.status !== "started") throw new Error("expected first daemon");
      try {
        const second = await startLocalDaemon({ server: server("0.2.0"), stateDir, transport: "unix" });
        if (second.status !== "started") throw new Error("expected newer daemon");
        try {
          await first.close();
          expect((await discoverLocalDaemon(app, { serviceFilePath: second.serviceFilePath }))?.health.version)
            .toBe("0.2.0");
        } finally {
          await second.close();
        }
      } finally {
        await first.close();
      }
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from "vitest";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { createHarnessServer, trustedLocalAccess } from "../../../packages/harness/core/index";
import { parseCliArgs, runHarnessCli } from "../../../packages/harness/node/index";

const greet = defineInteraction({
  id: "cli.greet",
  summary: "Greet a user with count",
  input: b.object({ name: b.string(), count: b.number() }),
  output: b.object({ text: b.string(), location: b.string() }),
  reads: [],
  changes: [],
});

const inspect = defineInteraction({
  id: "cli.inspect",
  summary: "Inspect hidden detail",
  output: b.object({ ok: b.boolean() }),
  reads: ["project"],
  changes: [],
});

function createBufferStream() {
  const chunks: string[] = [];
  return {
    stream: {
      write(chunk: unknown) {
        chunks.push(String(chunk));
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

describe("Thin CLI runner binder (@foxworth/boundary/harness/node)", () => {
  it("parses positional args and typed flags cleanly", () => {
    const parsed = parseCliArgs([
      "greet",
      "--name",
      "Ada",
      "--count=3",
      "--no-json",
      "--location",
      "/repo/a",
    ]);
    expect(parsed.positionals).toEqual(["greet"]);
    expect(parsed.flags).toEqual({
      name: "Ada",
      count: "3",
      json: false,
      location: "/repo/a",
    });
  });

  it("runs health, progressive discovery, aliased ops, validation errors, and NDJSON events", async () => {
    const host = createHost(
      { greet, inspect },
      {
        installationId: "installation:harness:cli",
        realizationVersion: "1",
        handlers: {
          greet: (input, ctx: { location: string }) => ({
            text: `${input.name} x${input.count}`,
            location: ctx.location,
          }),
          inspect: () => ({ ok: true }),
        },
        callers: { all: { direct: ["greet", "inspect"], admit: () => true } },
      },
    );
    const server = createHarnessServer({
      app: "mycli",
      version: "0.2.0",
      binding: host.bindings.all,
      access: trustedLocalAccess("cli-owner"),
      context: (info) => ({ location: info.location ?? "cwd" }),
      discovery: { core: ["cli.greet"] },
    });

    // 1. health
    const out1 = createBufferStream();
    const r1 = await runHarnessCli(["health", "--json"], {
      app: "mycli",
      fetch: server.fetch,
      stdout: out1.stream,
    });
    expect(r1.exitCode).toBe(0);
    expect(JSON.parse(out1.text())).toMatchObject({
      ok: true,
      value: { app: "mycli", version: "0.2.0" },
    });

    // 2. ops (compact core surface) & search (full catalog) & describe
    const out2 = createBufferStream();
    const r2 = await runHarnessCli(["ops"], {
      app: "mycli",
      fetch: server.fetch,
      stdout: out2.stream,
    });
    expect(r2.exitCode).toBe(0);
    expect(JSON.parse(out2.text()).value.operations.map((o: { interactionId: string }) => o.interactionId)).toEqual([
      "cli.greet",
    ]);

    const out3 = createBufferStream();
    const r3 = await runHarnessCli(["search", "hidden", "--read-only"], {
      app: "mycli",
      fetch: server.fetch,
      stdout: out3.stream,
    });
    expect(r3.exitCode).toBe(0);
    expect(JSON.parse(out3.text()).value.operations.map((o: { interactionId: string }) => o.interactionId)).toEqual([
      "cli.inspect",
    ]);

    // 3. Direct invocation with alias + coerced flags + --location
    const out4 = createBufferStream();
    const r4 = await runHarnessCli(
      ["greet", "--name", "Grace", "--count", "2", "--location", "/workspace/x"],
      {
        app: "mycli",
        fetch: server.fetch,
        commandAliases: { greet: "cli.greet" },
        stdout: out4.stream,
      },
    );
    expect(r4.exitCode).toBe(0);
    expect(JSON.parse(out4.text())).toMatchObject({
      ok: true,
      delivery: "committed",
      value: { text: "Grace x2", location: "/workspace/x" },
    });

    // 4. Honest non-zero exit code on invalid JSON input (never exit 0 on failure)
    const out5 = createBufferStream();
    const r5 = await runHarnessCli(["cli.greet", "--input", "{not-json"], {
      app: "mycli",
      fetch: server.fetch,
      stdout: out5.stream,
    });
    expect(r5.exitCode).toBe(2);
    expect(JSON.parse(out5.text())).toMatchObject({
      ok: false,
      delivery: "not_started",
      error: { code: "INVALID_INPUT_JSON" },
    });

    // 5. NDJSON event streaming over SSE until AbortSignal
    const ac = new AbortController();
    const out6 = createBufferStream();
    const eventsPromise = runHarnessCli(["events", "--location", "/workspace/x"], {
      app: "mycli",
      fetch: server.fetch,
      stdout: out6.stream,
      signal: ac.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    server.observations.publish("compile.updated", { ok: true }, { location: "/workspace/x" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    ac.abort();
    const r6 = await eventsPromise;
    expect(r6.exitCode).toBe(0);
    const lines = out6
      .text()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.some((line) => line.event === "ready")).toBe(true);
    expect(lines.some((line) => line.event === "compile.updated")).toBe(true);
  });
});

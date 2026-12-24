import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const distDir = fileURLToPath(new URL("../dist", import.meta.url));

function externalImportsOf(entryFile: string): Set<string> {
  const seenFiles = new Set<string>();
  const externals = new Set<string>();
  const queue = [resolve(distDir, entryFile)];

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seenFiles.has(file)) continue;
    seenFiles.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(
      /\b(?:import|export)\b[^'"]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']/gu,
    )) {
      const spec = match[1] ?? match[2]!;
      if (spec.startsWith("./") || spec.startsWith("../")) {
        queue.push(resolve(dirname(file), spec));
      } else {
        externals.add(spec);
      }
    }
  }
  return externals;
}

describe("built @foxworth/harness package portability and peer externalization", () => {
  it("keeps core, mcp, electron, and telemetry entries free of node:* built-ins", () => {
    for (const entry of ["index.js", "mcp.js", "electron.js", "telemetry.js"]) {
      const externals = [...externalImportsOf(entry)];
      for (const dep of externals) {
        expect(dep, `${entry} must not import ${dep}`).not.toMatch(/^node:/u);
      }
    }
  });

  it("externalizes @foxworth/boundary and optional peers without bundling them", () => {
    const coreDeps = [...externalImportsOf("index.js")];
    expect(coreDeps.some((dep) => dep.startsWith("@foxworth/boundary"))).toBe(true);
    expect(coreDeps).not.toContain("@modelcontextprotocol/server");
    expect(coreDeps).not.toContain("electron");
    expect(coreDeps).not.toContain("@foxworth/boundary-telemetry");

    const telemetryDeps = [...externalImportsOf("telemetry.js")];
    expect(telemetryDeps).toContain("@foxworth/boundary-telemetry");
    expect(readFileSync(join(distDir, "telemetry.js"), "utf8")).not.toMatch(
      /function (?:createRingBufferTap|createTelemetryAggregator|analyzeBoundaryDebt)\b/u,
    );

    const mcpDeps = [...externalImportsOf("mcp.js")];
    expect(mcpDeps).toContain("@modelcontextprotocol/server");
    expect(mcpDeps).not.toContain("@foxworth/boundary/mcp");
    expect(mcpDeps).toContain("@foxworth/boundary/http");
    expect(externalImportsOf("node.js")).toContain("@foxworth/boundary/http/node");
    expect(externalImportsOf("electron.js")).not.toContain("@foxworth/boundary/electron/ipc");
    expect(readFileSync(join(distDir, "electron.d.ts"), "utf8")).toContain("@foxworth/boundary/electron/ipc");
  });

  it("emits non-empty NodeNext-compatible .d.ts files for every subpath", () => {
    for (const rel of ["index.d.ts", "node.d.ts", "mcp.d.ts", "electron.d.ts", "telemetry.d.ts"]) {
      const dts = readFileSync(join(distDir, rel), "utf8");
      expect(dts.length).toBeGreaterThan(0);
      for (const match of dts.matchAll(/\b(?:from|import)\s*\(?["'](\.\.?\/[^"']+)["']/gu)) {
        expect(match[1]).toMatch(/\.m?js$/u);
      }
    }
  });
});

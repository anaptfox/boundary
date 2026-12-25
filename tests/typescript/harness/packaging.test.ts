import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const distDir = fileURLToPath(new URL("../../../packages/dist", import.meta.url));
const manifest = JSON.parse(readFileSync(join(distDir, "../package.json"), "utf8"));
const optionalPeers = Object.keys(manifest.peerDependenciesMeta);
const portable = ["telemetry", "harness", "harness/mcp", "harness/electron", "harness/telemetry"];

/** Every external module an entry reaches, following Boundary's own subpaths. */
function externalImportsOf(entry: string): Set<string> {
  const seen = new Set<string>();
  const externals = new Set<string>();
  const queue = [join(distDir, `${entry}.js`)];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(
      /\b(?:import|export)\b[^'"]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']/gu,
    )) {
      const spec = match[1] ?? match[2]!;
      if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec));
      else if (spec === manifest.name) queue.push(join(distDir, "index.js"));
      else if (spec.startsWith(`${manifest.name}/`)) queue.push(join(distDir, `${spec.slice(manifest.name.length + 1)}.js`));
      else externals.add(spec);
    }
  }
  return externals;
}

describe("built Harness and Telemetry entries", () => {
  it("keeps every entry but /harness/node free of node:* built-ins", () => {
    for (const entry of portable) {
      expect([...externalImportsOf(entry)].filter((spec) => spec.startsWith("node:")), entry).toEqual([]);
      expect(manifest.publishConfig.exports[`./${entry}`], entry).toBe(`./dist/${entry}.js`);
    }
    expect(manifest.publishConfig.exports["./harness/node"]).toEqual({
      types: "./dist/harness/node.d.ts",
      node: "./dist/harness/node.js",
    });
  });

  it("loads optional peers only from the entry that needs them", () => {
    const peersOf = (entry: string) => [...externalImportsOf(entry)].filter((spec) =>
      optionalPeers.some((peer) => spec === peer || spec.startsWith(`${peer}/`)));
    expect(peersOf("harness/mcp")).toEqual(["@modelcontextprotocol/server"]);
    for (const entry of ["index", "telemetry", "harness", "harness/node", "harness/electron", "harness/telemetry"]) {
      expect(peersOf(entry), entry).toEqual([]);
    }
  });

  it("emits NodeNext-compatible declarations for every entry", () => {
    for (const entry of [...portable, "harness/node"]) {
      const dts = readFileSync(join(distDir, `${entry}.d.ts`), "utf8");
      expect(dts.length).toBeGreaterThan(0);
      for (const match of dts.matchAll(/\b(?:from|import)\s*\(?["'](\.\.?\/[^"']+)["']/gu)) {
        expect(match[1]).toMatch(/\.m?js$/u);
      }
    }
  });
});

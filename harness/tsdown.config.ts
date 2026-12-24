import { defineConfig } from "tsdown";

const neverBundle = [
  /^@foxworth\/boundary(?:\/|$)/u,
  /^@foxworth\/boundary-telemetry(?:\/|$)/u,
  /^@modelcontextprotocol\/server(?:\/|$)/u,
  /^electron$/u,
  /^node:/u,
];

export default defineConfig({
  entry: {
    index: "src/core/index.ts",
    node: "src/node/index.ts",
    mcp: "src/mcp/index.ts",
    electron: "src/electron/index.ts",
    telemetry: "src/telemetry/index.ts",
  },
  outDir: "dist",
  format: "esm",
  platform: "neutral",
  target: "es2022",
  dts: true,
  tsconfig: "tsconfig.build.json",
  sourcemap: false,
  clean: true,
  deps: {
    neverBundle,
  },
  publint: true,
  attw: { profile: "esm-only", level: "error" },
  failOnWarn: true,
  // Same compiler and exception as packages/tsdown.config.ts.
  suppressWarnings: [/TypeScript 7\.0 does not yet have a stable API/u],
});

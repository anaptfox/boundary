import { defineConfig } from "tsdown";

export default defineConfig({
  entry: { index: "src/index.ts" },
  outDir: "dist",
  format: "esm",
  platform: "neutral",
  target: "es2022",
  fixedExtension: false,
  dts: true,
  clean: true,
  deps: {
    neverBundle: [/^@foxworth\/boundary(?:\/.*)?$/u],
  },
  tsconfig: "./tsconfig.build.json",
});

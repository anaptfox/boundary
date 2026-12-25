import { defineConfig } from "vitest/config";

// Harness tests open loopback sockets and read packages/dist, so they run apart from the unit suite.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/typescript/harness/**/*.test.ts"],
  },
});

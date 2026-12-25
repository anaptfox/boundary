// Install the packed SDK outside the workspace and run every Harness entry,
// first with no optional peers and then with the MCP ones.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WORKSPACE_ROOT } from "../../scripts/build/sdk.ts";

const at = (...parts) => path.join(WORKSPACE_ROOT, ...parts);
const manifestOf = (...parts) => JSON.parse(readFileSync(at(...parts, "package.json"), "utf8"));
const sdk = manifestOf("packages");
const workspace = manifestOf();
const cwd = mkdtempSync(path.join(tmpdir(), "harness-packed-"));
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
try {
  copyFileSync(at(`dist/boundary/foxworth-boundary-${sdk.version}.tgz`), path.join(cwd, "boundary.tgz"));
  const dependencies = { [sdk.name]: "file:./boundary.tgz" };
  // pnpm 12 reads this setting only from its YAML file.
  writeFileSync(path.join(cwd, "pnpm-workspace.yaml"), "autoInstallPeers: false\n");
  const install = () => {
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ private: true, type: "module", dependencies }));
    run("pnpm", "install", "--offline", "--ignore-scripts", "--no-frozen-lockfile");
  };
  install();
  run(process.execPath, "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createTwoPhaseAcceptance } from "@foxworth/boundary/harness";
    import "@foxworth/boundary/telemetry";
    import "@foxworth/boundary/harness/electron";
    import "@foxworth/boundary/harness/node";
    import "@foxworth/boundary/harness/telemetry";
    assert.equal(typeof createTwoPhaseAcceptance, "function");
    for (const peer of ["electron", "@modelcontextprotocol/server"]) {
      assert.throws(() => import.meta.resolve(peer), { code: "ERR_MODULE_NOT_FOUND" });
    }
    await assert.rejects(import("@foxworth/boundary/harness/mcp"), { code: "ERR_MODULE_NOT_FOUND" });
  `);
  for (const name of ["@modelcontextprotocol/client", "@modelcontextprotocol/server"]) {
    const range = sdk.peerDependencies[name] ?? workspace.devDependencies[name];
    assert.match(range, /^\^\d+\.\d+\.\d+$/);
    dependencies[name] = range.slice(1);
  }
  install();
  copyFileSync(at("examples/harness/doors.ts"), path.join(cwd, "doors.ts"));
  run(at("node_modules/.bin/tsc"), "--ignoreConfig", "--noEmit", "--strict", "--skipLibCheck",
    "--target", "esnext", "--module", "nodenext", "--typeRoots", at("node_modules/@types"), "--types", "node", "doors.ts");
  run(process.execPath, "doors.ts");
  copyFileSync(at("tests/process/harness-mcp-workerd-schema.mjs"), path.join(cwd, "mcp-workerd-schema.mjs"));
  run(process.execPath, "--conditions=workerd", "mcp-workerd-schema.mjs");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

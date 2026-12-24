// Exercise the actual archive outside the workspace, without sibling resolutions.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const cwd = mkdtempSync(join(tmpdir(), "harness-packed-"));
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
try {
  copyFileSync(`../dist/harness/foxworth-harness-${pkg.version}.tgz`, join(cwd, "harness.tgz"));
  const sdk = JSON.parse(readFileSync("../packages/package.json", "utf8"));
  const telemetry = JSON.parse(readFileSync("../telemetry/package.json", "utf8"));
  copyFileSync(`../dist/boundary/foxworth-boundary-${sdk.version}.tgz`, join(cwd, "boundary.tgz"));
  copyFileSync(`../dist/boundary-telemetry/foxworth-boundary-telemetry-${telemetry.version}.tgz`, join(cwd, "telemetry.tgz"));
  copyFileSync("examples/doors.ts", join(cwd, "doors.ts"));
  const dependencies = { "@foxworth/harness": "file:./harness.tgz", "@foxworth/boundary": "file:./boundary.tgz" };
  function install() {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module", dependencies }));
    run("pnpm", "install", "--offline", "--ignore-scripts", "--no-frozen-lockfile", "--config.auto-install-peers=false");
  }
  install();
  run(process.execPath, "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createTwoPhaseAcceptance } from "@foxworth/harness";
    import "@foxworth/harness/electron";
    import "@foxworth/harness/node";
    assert.equal(typeof createTwoPhaseAcceptance, "function");
    for (const peer of ["electron", "@foxworth/boundary-telemetry", "@modelcontextprotocol/server"]) {
      assert.throws(() => import.meta.resolve(peer), {code: "ERR_MODULE_NOT_FOUND"});
    }
  `);
  for (const name of ["@modelcontextprotocol/client", "@modelcontextprotocol/server"]) {
    const range = pkg.peerDependencies[name] ?? pkg.devDependencies[name];
    assert.match(range, /^\^\d+\.\d+\.\d+$/);
    dependencies[name] = range.slice(1);
  }
  dependencies["@foxworth/boundary-telemetry"] = "file:./telemetry.tgz";
  install();
  run(process.execPath, "--input-type=module", "-e", 'import "@foxworth/harness/telemetry"');
  run(resolve("node_modules/.bin/tsc"), "--ignoreConfig", "--noEmit", "--strict", "--skipLibCheck",
    "--target", "esnext", "--module", "nodenext", "--typeRoots", resolve("node_modules/@types"), "--types", "node", "doors.ts");
  run(process.execPath, "doors.ts");
  copyFileSync("tests/process/mcp-workerd-schema.mjs", join(cwd, "mcp-workerd-schema.mjs"));
  run(process.execPath, "--conditions=workerd", "mcp-workerd-schema.mjs");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

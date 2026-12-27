// Load the staged package outside the workspace, with no installed peers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ARTIFACT_ROOT, WORKSPACE_ROOT } from "../../scripts/build/sdk.ts";

const adapters = {
  "./plugin": "@bytecodealliance/jco",
  "./automerge": "@automerge/automerge",
  "./yjs": "yjs",
};
const root = mkdtempSync(path.join(tmpdir(), "boundary-independent-"));
try {
  const staged = path.join(root, "node_modules/@foxworth/boundary");
  cpSync(ARTIFACT_ROOT, staged, { recursive: true });
  for (const dir of [path.join(WORKSPACE_ROOT, "packages"), staged]) {
    const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    for (const [key, peer] of Object.entries(adapters)) {
      assert(!Object.hasOwn(manifest.exports, key), key);
      for (const field of ["dependencies", "peerDependencies", "peerDependenciesMeta", "optionalDependencies"]) {
        assert(!Object.hasOwn(manifest[field] ?? {}, peer), peer);
      }
    }
  }
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    for (const key of ${JSON.stringify(Object.keys(adapters))}) {
      await assert.rejects(import("@foxworth/boundary" + key.slice(1)), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    }
    for (const key of ["", "/program", "/control", "/handoff", "/client", "/http", "/webmcp", "/waist", "/reach", "/bus", "/telemetry", "/devtools", "/harness", "/harness/node", "/harness/electron", "/harness/telemetry"]) {
      const url = import.meta.resolve("@foxworth/boundary" + key);
      assert(url.startsWith(new URL("./node_modules/@foxworth/boundary/dist/", import.meta.url).href));
      await import(url);
    }
  `], { cwd: root, stdio: "inherit" });
} finally {
  rmSync(root, { recursive: true, force: true });
}

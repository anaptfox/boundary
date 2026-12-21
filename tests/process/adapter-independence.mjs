// Build the remaining SDK without optional adapter sources or declared peers.
// Never rewrite the developer's manifest or the staged release package.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WORKSPACE_ROOT } from "../../scripts/build/sdk.ts";

const adapters = {
  "./mcp": "@modelcontextprotocol/server",
  "./automerge": "@automerge/automerge",
  "./yjs": "yjs",
};
const root = mkdtempSync(path.join(tmpdir(), "boundary-independent-"));
const sdk = path.join(root, "packages");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

try {
  const manifest = read(path.join(WORKSPACE_ROOT, "packages/package.json"));
  const omit = new Set(["dist", "node_modules"]);
  for (const [key, peer] of Object.entries(adapters)) {
    const entry = manifest.exports[key];
    assert.equal(path.basename(entry), "index.ts");
    omit.add(path.dirname(entry).replace(/^\.\//u, ""));
    delete manifest.exports[key];
    delete manifest.publishConfig.exports[key];
    delete manifest.peerDependencies[peer];
    delete manifest.peerDependenciesMeta[peer];
    delete manifest.devDependencies[peer];
  }
  const source = path.join(WORKSPACE_ROOT, "packages");
  cpSync(source, sdk, { recursive: true, filter: (file) => !omit.has(path.relative(source, file)) });
  for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "tsconfig.json", "scripts/build", "scripts/check/module-graph.mjs"]) {
    cpSync(path.join(WORKSPACE_ROOT, file), path.join(root, file), { recursive: true });
  }
  // Install the unchanged locked graph in isolation before mutating the fixture.
  execFileSync("pnpm", ["install", "--offline", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: root, stdio: "inherit",
  });
  appendFileSync(path.join(root, "pnpm-workspace.yaml"), "\nverifyDepsBeforeRun: false\n");
  writeFileSync(path.join(sdk, "package.json"), JSON.stringify(manifest, null, 2));
  execFileSync(process.execPath, ["scripts/build/build-packages.mjs"], { cwd: root, stdio: "inherit" });
  const staged = path.join(root, "dist/boundary");
  const built = read(path.join(staged, "package.json"));
  assert.deepEqual(Object.keys(built.exports).sort(), Object.keys(manifest.exports).sort());
  assert(!Object.hasOwn(built.exports, "./plugin"));
  for (const peer of [...Object.values(adapters), "@bytecodealliance/jco"]) assert(!Object.hasOwn(built.peerDependencies, peer));
  // Remove all build-time dependencies before loading the packed entrypoints.
  rmSync(path.join(root, "node_modules"), { recursive: true, force: true });
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    for (const key of ${JSON.stringify([...Object.keys(adapters), "./plugin"])}) {
      await assert.rejects(import("@foxworth/boundary" + key.slice(1)), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    }
    for (const key of ["", "/program", "/control", "/handoff", "/client", "/http", "/webmcp", "/waist", "/reach", "/bus"]) {
      const url = import.meta.resolve("@foxworth/boundary" + key);
      assert(url.startsWith(new URL("./dist/", import.meta.url).href));
      await import(url);
    }
  `], { cwd: staged, stdio: "inherit" });
} finally {
  rmSync(root, { recursive: true, force: true });
}

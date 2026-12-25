#!/usr/bin/env node
// Rust architectural boundaries inside the one `boundary` crate.
//
// Separate crates used to enforce these by construction. Modules do not, so
// this check reads the reviewed rules in config/rust-architecture.json.
//
// Invariants:
//   1. The workspace holds exactly the listed crates, all on one MSRV.
//   2. Core never names an optional module, and an optional module names only
//      the ones it may use. Each is compiled behind its own feature.
//   3. Runtime and transport crates appear only under the features that may
//      hold them, by Cargo's own resolved graph.
//   4. Unsafe code is allowed in one module, and forbidden when it is off.
//   5. No production source file exceeds the line limit.
//   6. No production source file re-exports with `pub use …::*`: every public
//      name is listed where it is exported, so a submodule cannot widen the API.
//   7. The Rust workspace version equals the npm package version: one release family.

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const configPath = join(root, "config", "rust-architecture.json");
const config = JSON.parse(readFileSync(configPath, "utf8"));
const rules = (section) => Object.fromEntries(Object.entries(section).filter(([key]) => key !== "$comment"));
const modules = rules(config.modules);
const runtimeDependencies = rules(config.runtimeDependencies);
const failures = [];
const cargo = (...args) => execFileSync("cargo", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// 1. Workspace members and MSRV.
const metadata = JSON.parse(cargo("metadata", "--no-deps", "--format-version", "1", "--locked"));
const expected = new Set([...config.crates, ...config.examples]);
for (const { name, rust_version: rustVersion } of metadata.packages) {
  if (!expected.delete(name)) failures.push(`${name}: not listed in config/rust-architecture.json`);
  if (rustVersion !== config.rustVersion) failures.push(`${name}: rust-version is ${rustVersion}, expected ${config.rustVersion}`);
}
for (const name of expected) failures.push(`${name}: listed but absent from the workspace`);

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".rs") ? [full] : [];
  });
}

const crateRoot = join(root, "crates", "boundary", "src");
const lib = readFileSync(join(crateRoot, "lib.rs"), "utf8");
const names = Object.keys(modules);
/** Source without line comments, so prose and doc links are not dependencies. */
const code = (source) => source.replace(/\/\/.*$/gmu, "");

// 2. Module direction.
for (const name of names) {
  if (!new RegExp(`#\\[cfg\\(feature = "${name}"\\)\\]\\n(?:#\\[[^\\n]*\\]\\n)*pub mod ${name};`, "u").test(lib)) {
    failures.push(`lib.rs: \`pub mod ${name}\` must be gated by the "${name}" feature`);
  }
}
for (const file of sourceFiles(crateRoot)) {
  const [owner] = relative(crateRoot, file).split("/");
  // The binary uses the public API like any other consumer.
  if (owner === "bin") continue;
  const allowed = owner in modules ? [owner, ...modules[owner]] : [];
  const text = code(readFileSync(file, "utf8"));
  const used = new Set([...text.matchAll(/\b(?:crate|boundary)::(\w+)/gu)].map((match) => match[1]));
  for (const group of text.matchAll(/\b(?:crate|boundary)::\{([\s\S]*?)\};/gu)) {
    for (const match of group[1].matchAll(/(?:^|,|\{)\s*(\w+)/gu)) used.add(match[1]);
  }
  for (const name of names) {
    if (used.has(name) && !allowed.includes(name)) failures.push(`${relative(root, file)}: may not use the optional module "${name}"`);
  }
}

// 3. Runtime dependencies per feature.
const boundary = metadata.packages.find(({ name }) => name === "boundary");
for (const feature of ["", ...Object.keys(boundary.features)]) {
  const tree = cargo("tree", "-p", "boundary", "-e", "normal", "--prefix", "none", "--format", "{p}", "--locked",
    "--no-default-features", ...(feature ? ["--features", feature] : []));
  const present = new Set(tree.split("\n").map((line) => line.split(" ")[0]));
  for (const [dependency, features] of Object.entries(runtimeDependencies)) {
    if (present.has(dependency) && !features.includes(feature)) {
      failures.push(`feature "${feature || "(none)"}" pulls in "${dependency}"`);
    }
  }
}

// 4. Unsafe code.
if (!lib.includes(`#![cfg_attr(not(feature = "${config.unsafeModule}"), forbid(unsafe_code))]`) || !lib.includes("#![deny(unsafe_code)]")) {
  failures.push(`lib.rs: must deny unsafe code, and forbid it unless "${config.unsafeModule}" is on`);
}
for (const file of sourceFiles(join(root, "crates"))) {
  const allowances = [...code(readFileSync(file, "utf8")).matchAll(/(?:allow|expect|warn)\([^)]*\bunsafe_code\b[^)]*\)\]\s*(?:#\[[^\n]*\]\s*)*([^\n]*)/gu)];
  for (const [, item] of allowances) {
    if (file !== join(crateRoot, "lib.rs") || item !== `pub mod ${config.unsafeModule};`) {
      failures.push(`${relative(root, file)}: only \`pub mod ${config.unsafeModule}\` may lift the unsafe ban`);
    }
  }
}

// 5 and 6. Deep-module size limit and explicit exports across production sources.
for (const crate of config.crates) {
  for (const file of sourceFiles(join(root, "crates", crate, "src"))) {
    const rel = relative(root, file);
    const source = readFileSync(file, "utf8");
    const lines = source.split("\n").length;
    if (lines > config.lineLimit) failures.push(`${rel}: ${lines} lines exceeds ${config.lineLimit}`);
    for (const match of source.matchAll(/^\s*pub(?:\([^)]*\))?\s+use\s+[^;]*::\*\s*;/gmu)) {
      const line = source.slice(0, match.index).split("\n").length;
      failures.push(`${rel}:${line}: glob re-export; list the exported names`);
    }
  }
}

// 7. One version.
const npmVersion = JSON.parse(readFileSync(join(root, "packages", "package.json"), "utf8")).version;
if (boundary.version !== npmVersion) {
  failures.push(`Cargo workspace version ${boundary.version} differs from @foxworth/boundary ${npmVersion}`);
}

if (failures.length > 0) {
  console.error("Rust architecture check failed:\n");
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  console.error(`\n${failures.length} violation(s). Rules: ${configPath}`);
  process.exit(1);
}
console.log(`✓ rust architecture — ${config.crates.length} crates, ${names.length} optional modules, ${Object.keys(boundary.features).length} features`);

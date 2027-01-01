import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateProjectionBindingManifest } from "@foxworth/boundary/handoff";
import {
  canonicalJson,
  digestInteractionContract,
  digestProgram,
  hashJson,
  type InteractionDescriptor,
  type JsonObject,
} from "@foxworth/boundary/program";

interface ProjectedEntry {
  alias: string;
  interactionId: string;
  expectedContractDigest: string;
  inputArity: 0 | 1;
  modes: string[];
}

interface ProjectionPayload {
  version: number;
  projectionDigest: string;
  program: {
    version: number;
    interactions: InteractionDescriptor[];
    programDigest: string;
  };
  interactions: ProjectedEntry[];
}

interface ParityPayload {
  developerProjection: ProjectionPayload;
  agentProjection: ProjectionPayload;
  installation: {
    version: number;
    installationId: string;
    program: JsonObject;
    catalog: JsonObject;
    installationDigest: string;
  };
  developerBinding: JsonObject & { bindingDigest: string; projectionDigest: string };
  agentBinding: JsonObject & { bindingDigest: string; projectionDigest: string };
  canonicalFloats: string;
}

const local = join(process.env.HOME!, ".blood/toolchains/v0.0.28/blood");
const installed = existsSync(local) ? local : "blood";
let blood = process.env.BLOOD_TYPED_BIN ?? process.env.BLOOD_BIN ?? installed;
// The legacy core can still be tested next to the 0.0.28 authoring package.
if (!process.env.BLOOD_TYPED_BIN && process.env.BLOOD_BIN &&
    /^blood 0\.0\.19\b/.test(execFileSync(blood, ["--version"], { encoding: "utf8" }))) {
  blood = installed;
}
const version = execFileSync(blood, ["--version"], { encoding: "utf8" });
assert.match(version, /^blood 0\.0\.28\b/, "set BLOOD_TYPED_BIN to Blood 0.0.28");
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const stage = mkdtempSync(join(tmpdir(), "boundary-blood-sdk-parity-"));
const members = ["blood", "blood-typed", "blood-control", "blood-host/http", "blood-host/bus", "blood-wasm-host"];

function checkArchive(root: string) {
  const expected = new Map<string, string>();
  for (const member of members) {
    for (const file of readdirSync(join(repoRoot, member))) {
      if (file.endsWith(".blood") && !file.endsWith("_tests.blood")) {
        expected.set(join(member, file), join(member, file));
      }
    }
    for (const file of ["LICENSE", "NOTICE"]) expected.set(join(member, file), file);
  }
  const engine = "blood-wasm-host/engine";
  for (const file of ["Cargo.toml", "Cargo.lock", "src/main.rs", "src/limits.rs", "src/protocol.rs"]) {
    expected.set(join(engine, file), join(engine, file));
  }
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(file => !file.isDirectory());
  assert.equal(files.length, expected.size, "unexpected archive contents");
  for (const file of files) assert.ok(file.isFile(), file.name);
  for (const [path, source] of expected) {
    assert.ok(readFileSync(join(root, path)).equals(readFileSync(join(repoRoot, source))), path);
  }
}

try {
  const home = join(stage, "home");
  const ws = join(stage, "ws");
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home };
  // Resolve the pinned compiler's own store even with a legacy override.
  Reflect.deleteProperty(env, "BLOOD_STD_STORE");
  mkdirSync(ws);
  for (const name of members) {
    mkdirSync(join(ws, name), { recursive: true });
    for (const file of readdirSync(join(repoRoot, name), { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith(".blood")) {
        copyFileSync(join(repoRoot, name, file.name), join(ws, name, file.name));
      }
    }
  }
  const workspace = join(ws, "workspace.blood");
  writeFileSync(workspace, `Workspace { members: ${JSON.stringify(members)} }\n`);
  execFileSync(blood, ["test"], { cwd: ws, env, stdio: "inherit", timeout: 180_000 });

  // Rebuild the external consumer from the archive alone.
  rmSync(ws, { recursive: true });
  mkdirSync(ws);
  const archive = join(stage, "source.tar.gz");
  execFileSync("sh", ["scripts/build/blood.sh", archive], { cwd: repoRoot });
  execFileSync("tar", ["-xzf", archive, "-C", ws]);
  checkArchive(ws);
  mkdirSync(join(ws, "parity"));
  for (const file of ["package.blood", "main.blood"]) {
    copyFileSync(join(here, file), join(ws, "parity", file));
  }
  writeFileSync(workspace, 'Workspace { members: ["blood", "blood-typed", "parity"] }\n');

  const bin = join(stage, "sdk-parity");
  execFileSync(blood, ["build", "sdk_parity.main", "-o", bin], {
    cwd: join(ws, "parity"),
    env,
    stdio: "inherit",
    timeout: 90_000,
  });

  const raw = execFileSync(bin, [], { encoding: "utf8", timeout: 10_000 });
  const payload = JSON.parse(raw) as ParityPayload;

  // 1. Canonical JSON float/integer parity with JS/TS canonicalJson
  const expectedFloats = canonicalJson({ z: -0.0, f: 1.125, s: 1e-6, t: 1e-7, b: 1e20, e: 1e21, "é": 1.0 });
  assert.equal(payload.canonicalFloats, expectedFloats);

  // 2. Verify every contractDigest, programDigest, and projectionDigest against TypeScript Boundary SDK
  for (const label of ["developerProjection", "agentProjection"] as const) {
    const proj = payload[label];
    assert.equal(proj.version, 1, label);
    for (const d of proj.program.interactions) {
      assert.equal(d.contractDigest, digestInteractionContract(d.contract), `${label}:${d.contract.id}`);
    }
    assert.equal(proj.program.programDigest, digestProgram(proj.program.interactions), `${label}:programDigest`);

    const projIdentity = {
      program: proj.program.programDigest,
      interactions: proj.interactions.map(item => ({
        alias: item.alias,
        interaction: item.interactionId,
        contract: item.expectedContractDigest,
        arity: item.inputArity === 0 ? "zero" : "one",
        modes: item.modes.length === 2 ? "direct-and-request" : (item.modes[0] ?? ""),
      })),
    };
    assert.equal(proj.projectionDigest, hashJson("boundary.projection/v1", projIdentity), `${label}:projectionDigest`);
  }

  // 3. Verify installationDigest against TypeScript Boundary SDK
  const inst = payload.installation;
  assert.equal(
    inst.installationDigest,
    hashJson("boundary.installation/v1", { version: 1, program: inst.program, catalog: inst.catalog }),
    "installationDigest",
  );

  // 4. Validate complete BindingManifests through TypeScript's strict validator (recomputes bindingDigest!)
  const devBinding = validateProjectionBindingManifest(payload.developerBinding);
  assert.equal(devBinding.bindingDigest, payload.developerBinding.bindingDigest);
  assert.equal(devBinding.projectionDigest, payload.developerProjection.projectionDigest);
  assert.equal(devBinding.interactions.length, 4);

  const agentBinding = validateProjectionBindingManifest(payload.agentBinding);
  assert.equal(agentBinding.bindingDigest, payload.agentBinding.bindingDigest);
  assert.equal(agentBinding.projectionDigest, payload.agentProjection.projectionDigest);
  assert.equal(agentBinding.interactions.length, 2);

  // Keep the direct Node invocation available for hosts without a Rust toolchain.
  const rustValidator = process.argv[2];
  if (rustValidator) {
    const { canonicalFloats: _, ...manifests } = payload;
    const roundTrip = execFileSync(rustValidator, [], {
      input: JSON.stringify(manifests), encoding: "utf8", timeout: 10_000,
    });
    assert.deepEqual(JSON.parse(roundTrip), manifests);
    console.log("Rust validated and round-tripped both projections, the installation and both bindings");
  }

  // 5. Verify Living Sand `host-client.mjs` projectedTools compatibility on Blood's ProjectionManifest
  const defs = new Map(payload.developerProjection.program.interactions.map(d => [d.contract.id, d.contract]));
  const tools = payload.developerProjection.interactions.map(p => {
    const contract = defs.get(p.interactionId);
    assert(contract, `missing contract for ${p.alias}`);
    return {
      name: p.alias,
      inputSchema: contract.inputSchema,
      readOnlyHint: contract.changes.length === 0,
    };
  });
  assert.deepEqual(
    tools.map(t => [t.name, t.readOnlyHint]),
    [
      ["command", false],
      ["inspect", true],
      ["scene_inspect", true],
      ["work_inspect", true],
    ],
  );
  if (process.env.LIVING_SAND_HOST_CLIENT) {
    // Exercise a consumer-owned checkout without making it a build dependency.
    const { projectedTools } = await import(pathToFileURL(process.env.LIVING_SAND_HOST_CLIENT).href);
    const actual = projectedTools(payload.developerProjection);
    assert.deepEqual(actual.map((tool: { name: string; annotations: { readOnlyHint: boolean }; inputSchema: JsonObject }) => ({
      name: tool.name, inputSchema: tool.inputSchema, readOnlyHint: tool.annotations.readOnlyHint,
    })), tools);
    console.log("Living Sand host-client projectedTools accepted the packed Blood projection");
  }
  // Confirm open nested struct `MaterialCommandBody` was closed and u64 in Revision was clamped to safe-integer max!
  const cmdContract = defs.get("sand.material.command");
  assert(cmdContract);
  const inputProps = cmdContract.inputSchema.properties as Record<string, JsonObject>;
  const outputProps = cmdContract.outputSchema.properties as Record<string, JsonObject>;
  assert.equal(inputProps.command?.additionalProperties, false);
  assert.equal(outputProps.revision?.maximum, 9007199254740991);
  assert.equal(outputProps.revision?.minimum, 0);

  console.log(
    "Blood SDK parity passed: canonical JSON, contract/program/projection/installation/binding digests, and Living Sand manifest tools match TypeScript byte-for-byte",
  );
} finally {
  rmSync(stage, { recursive: true, force: true });
}

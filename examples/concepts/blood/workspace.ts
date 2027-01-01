import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Blood v0.0.19 (2d107f137191b2c89b36998034017627a48fbf34)
// compiler/drive/packages/cli_tests.blood:481–494 requires path dependencies
// to be members of the same workspace. Stage the library alongside each
// generated program, with no test inputs, caches or untracked compiler state.
export function stageProgram(root: string, kind: "caller" | "host") {
  const source = join(import.meta.dirname, "../../../blood");
  const library = join(root, "blood");
  const program = join(root, kind);
  mkdirSync(library);
  mkdirSync(program);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (name.endsWith(".blood") && !name.endsWith("_tests.blood")) {
      copyFileSync(join(source, name), join(library, name));
    }
  }
  writeFileSync(join(root, "workspace.blood"), `Workspace { members: ["blood", "${kind}"] }\n`);
  const files = kind === "caller" ? ["wire.blood"] : ["host.blood", "derive.blood"];
  for (const name of ["package.blood", ...files]) {
    copyFileSync(join(import.meta.dirname, kind, name), join(program, name));
  }
  return program;
}

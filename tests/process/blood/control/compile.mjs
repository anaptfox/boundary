import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function compile(dir, source, member, entry, filename) {
  // Blood v0.0.19 (2d107f1), compiler/drive/packages/cli_tests.blood:481–494
  // requires local path dependencies to share a workspace.
  const library = join(source, "../../../../blood");
  mkdirSync(join(dir, "blood"));
  mkdirSync(join(dir, member));
  for (const name of readdirSync(library)) {
    if (!name.startsWith(".") && name.endsWith(".blood") && !name.endsWith("_tests.blood")) {
      copyFileSync(join(library, name), join(dir, "blood", name));
    }
  }
  for (const name of [filename, "package.blood"]) {
    copyFileSync(join(source, name), join(dir, member, name));
  }
  writeFileSync(join(dir, "workspace.blood"), `Workspace { members: ["blood", "${member}"] }\n`);
  execFileSync(process.env.BLOOD_BIN ?? "blood", ["build", entry, "-o", join(dir, "host")], {
    cwd: dir, env: { ...process.env, HOME: dir }, timeout: 90_000, stdio: "inherit",
  });
}

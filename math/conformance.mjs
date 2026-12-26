import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import laws from "./laws.json" with { type: "json" };

const ts = [], rust = [];
for (const law of laws) {
  if (law.id.startsWith("theory.")) continue;
  const fixture = law.fixture + ".json";
  const test = `tests/typescript/${law.typescript}.test.ts`;
  const native = `crates/boundary/tests/${law.rust}.rs`;
  readFileSync(`docs/spec/${law.spec}.md`);
  JSON.parse(readFileSync(`tests/conformance/v1/${fixture}`, "utf8"));
  for (const file of [test, native, `math/${law.module}.lean`]) {
    if (!readFileSync(file, "utf8").includes("conformance/v1/" + fixture)) {
      throw new Error(`${file} is missing the shared fixture for ${law.id}`);
    }
  }
  ts.push(test);
  rust.push("--test", law.rust);
}
if (ts.length !== 5) throw new Error("Expected five SDK law groups");
execFileSync("pnpm", ["test", ...ts], { stdio: "inherit" });
execFileSync("cargo", ["test", "-p", "boundary", ...rust], { stdio: "inherit" });

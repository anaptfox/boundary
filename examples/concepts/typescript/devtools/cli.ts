import { readFile, writeFile } from "node:fs/promises";
import { apps } from "./generate";

const [action = "demo", app = "both"] = process.argv.slice(2);
if (!["draft", "generate", "check", "demo", "json"].includes(action) ||
    !["todo", "folio", "both"].includes(app)) {
  console.error("Usage: just behaviors [draft|generate|check|demo|json] [todo|folio|both]");
  process.exit(2);
}
const selected = (["todo", "folio"] as const).filter(key => app === "both" || key === app);
for (const key of selected) {
  const { draft, file } = apps[key];
  const { source } = await draft();
  if (action === "draft") {
    console.log(source);
    continue;
  }
  if (!source) throw new Error("No readback drafts for " + key);
  if (action === "generate") {
    try {
      await writeFile(file, source, { flag: "wx" });
      console.log("Created", file.pathname);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (await readFile(file, "utf8") !== source) {
    throw new Error("Existing file differs. Review the new source with just behaviors draft " + key);
  }
  if (action === "generate") console.log("Unchanged", file.pathname);
}

if (action === "check" || action === "demo" || action === "json") {
  const { run } = await import("./run");
  const reports = [];
  for (const key of selected) {
    const report = await run[key](action !== "check");
    reports.push({ app: key, ...report });
    if (action !== "json") {
      console.log("\n" + key + "   generated / with application rules");
      for (const row of [...report.results, ...report.comparisons]) {
        const label = "store" in row ? row.id + " [" + row.store + "]" : row.id;
        console.log(label.padEnd(31), row.generated, "/", row.reviewed,
          row.failed.length ? "(" + row.failed.join(", ") + ")" : "");
      }
    }
    if (report.results.some(row => row.reviewed !== "pass" || !["pass", "needs expectation"].includes(row.generated)) ||
        report.comparisons.some(row => row.reviewed !== "regression" ||
          row.generated === "inconclusive")) {
      process.exitCode = 1;
    }
  }
  if (action === "json") console.log(JSON.stringify(reports, null, 2));
}

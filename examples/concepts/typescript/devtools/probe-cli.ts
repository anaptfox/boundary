import { probes } from "./probes";

const [app = "both", format = "text"] = process.argv.slice(2);
if (!["todo", "folio", "both"].includes(app) || !["text", "json"].includes(format)) {
  console.error("Usage: just probe [todo|folio|both] [text|json]");
  process.exit(2);
}
const results = [];
for (const name of ["todo", "folio"] as const) {
  if (name !== app && app !== "both") continue;
  const reports = await probes[name]();
  results.push({ name, reports });
  if (format === "json") continue;
  console.log("\n" + name.toUpperCase());
  for (const { store, observations, comparisons } of reports) {
    const { measured, planned } = comparisons.coverage;
    console.log("\n" + store, "·", measured + "/" + planned, "measured");
    for (const item of comparisons.cases) {
      console.log(" ", item.id, item.status, item.reason ?? "");
      for (const variant of item.variations) {
        console.log("    vary", variant.field, variant.status === "inconclusive"
          ? variant.reason : variant.affected?.join(", ") || "no visible change");
      }
    }
    for (const issue of observations.issues) console.log("  probe", issue.id, issue.reason);
  }
}
if (format === "json") console.log(JSON.stringify(results, null, 2));

import { current, demo, discover, lostWrite, verify } from "./devtools";

const [action = "demo", store = "current", format = "text"] = process.argv.slice(2);
if (!["demo", "discover", "check"].includes(action) || !["text", "json"].includes(format) ||
    !["current", "lost-write"].includes(store) || (action === "demo" && store !== "current") ||
    process.argv.length > 5) {
  console.error("Usage: just todo-dev [demo|discover|check] [current|lost-write] [text|json]");
  process.exit(2);
}
const open = store === "current" ? current : lostWrite;
const print = (report: unknown, lines: string[]) =>
  console.log(format === "json" ? JSON.stringify(report, null, 2) : lines.join("\n"));

function gaps(flow: Awaited<ReturnType<typeof discover>>) {
  if (!flow.complete) return ["INCONCLUSIVE  Missing observations. Withholding suggestions."];
  const label = (op: { caller: string; interaction: string }) => `${op.caller} / ${op.interaction}`;
  return [
    `${flow.installation} · ${flow.calls.length} calls · ${flow.debt.findings.length} debt findings`,
    ...flow.readbacks.map(pair =>
      `${pair.observed ? "SEEN" : "TRY "}  ${label(pair.after)} → ${label(pair.read)}  [${pair.shared.join(", ")}]`),
    "SEEN means the read ran. Review what it should return in completion.behavior.ts.",
  ];
}

function result(run: Awaited<ReturnType<typeof verify>>) {
  return [
    `${run.verdict.toUpperCase()}  ${run.trace.installation} · ${run.rule}`,
    `  ${run.trace.calls.map(c => c.caller + "/" + c.interaction).join(" → ")}`,
    `  expected  ${JSON.stringify(run.evidence.expected)}`,
    `  actual    ${JSON.stringify(run.evidence.actual)}`,
  ];
}

if (action === "discover") {
  const flow = await discover(open);
  print(flow, gaps(flow));
  if (!flow.complete) process.exitCode = 1;
} else if (action === "check") {
  const run = await verify(open);
  print(run, result(run));
  if (run.verdict !== "pass") process.exitCode = 1;
} else {
  const report = await demo();
  const { comparison, generated, flow } = report;
  const counts = Object.entries(generated).map(([name, sample]) =>
    `  ${name}  ${sample.ok ? "PASS" : "FAIL"}  ${sample.validCasesRun + sample.invalidCasesRun} probes across ${sample.checkedInteractions} interactions\n` +
    `    Valid inputs · ${sample.returned} returned · ${sample.denied} denied · ${sample.declaredErrors} declared errors`);
  print(report, [
    "BEFORE  Generated handler checks", ...counts,
    "", "DISCOVER  Existing Todo flow with the lost-write store", ...gaps(flow),
    "", "AFTER  One application rule on two fresh stores",
    ...result(comparison.before), ...result(comparison.after),
    "", `${comparison.verdict.toUpperCase()}  Reproduce with just todo-dev check lost-write`,
  ]);
  // This command demonstrates a negative control. 'check' is the actual CI gate.
  if (comparison.verdict !== "regression" || !flow.complete ||
      !generated.current.ok || !generated.candidate.ok) process.exitCode = 1;
}

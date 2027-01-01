import { check } from "@foxworth/boundary/devtools";
import { visibleSave } from "./behaviors";
import { current, staleBody } from "./fixture";
import { folioReport } from "./report";

const [action = "demo"] = process.argv.slice(2);
if (action === "check" || action === "stale-body") {
  const result = await check(action === "check" ? current : staleBody, visibleSave);
  console.log(result.verdict.toUpperCase(), result.rule, result.evidence);
  if (result.verdict !== "pass") process.exitCode = 1;
} else if (action === "demo" || action === "json") {
  const report = await folioReport();
  const { generated, discovery, repeatedConflicts, comparison, review } = report;
  if (action === "json") console.log(JSON.stringify(report, null, 2));
  else {
    for (const [name, sample] of Object.entries(generated)) {
      console.log(name, sample.ok ? "OK" : "FAIL", {
        returned: sample.returned, denied: sample.denied, declaredErrors: sample.declaredErrors,
        invalidProbes: sample.invalidCasesRun, skippedRequests: sample.skippedRequests,
      });
    }
    for (const pair of discovery.readbacks) {
      console.log(pair.observed ? "SEEN" : "TRY", pair.after, "→", pair.read);
    }
    for (const finding of repeatedConflicts.debt.findings) {
      if (finding.kind === "retry-thrash") console.log("REPEATED", finding.interactionId, finding.errorCode, finding.maxConsecutive);
    }
    console.log(comparison.verdict.toUpperCase(), comparison.before.rule);
    console.table({ current: comparison.before.evidence.actual, candidate: comparison.after.evidence.actual });
    console.log(review.verdict.toUpperCase(), review.rule, review.evidence.actual);
  }
  if (!generated.current.ok || !generated.candidate.ok || comparison.verdict !== "regression" ||
      !discovery.complete || !repeatedConflicts.complete || review.verdict !== "pass") process.exitCode = 1;
} else {
  console.error("Usage: just folio-dev [demo|json|check|stale-body]");
  process.exitCode = 2;
}

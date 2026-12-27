// A second consumer. Render library results directly, without invoking the CLI.
import { demo, discover } from "./devtools";

const { generated, comparison, flow } = await demo();
const original = await discover();
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function panel(trace: typeof flow, probes: typeof generated.current, run: typeof comparison.after) {
  const gap = trace.readbacks.find(pair => pair.after.caller === "agent" &&
    pair.after.interaction === "todos.complete" && pair.read.interaction === "todos.list");
  const evidence = run.evidence.actual;
  if (!evidence || typeof evidence !== "object" || !("visible" in evidence)) throw new Error("Unexpected Todo evidence");
  const state = (value: unknown) => value === true ? "Complete" : value === false ? "Open" : "Missing";
  const verdict = run.verdict;
  const steps = run.trace.calls.map((call, index) => {
    const value = [call.outcome === "returned" ? "Created" : call.outcome, state(evidence.acknowledged), state(evidence.visible)][index];
    return `<div class="step"><small>${index + 1} · ${escape(call.caller)}</small>
      <code>${escape(call.interaction)}</code><strong>${escape(value ?? "—")}</strong></div>`;
  });
  return `<section aria-label="${escape(trace.installation)}">
    <h3>Before <span>Check each operation</span></h3>
    <div class="box">
      <div class="metrics"><b>${probes.validCasesRun + probes.invalidCasesRun} probes · ${probes.ok ? "PASS" : "FAIL"}</b>
      <b>${trace.calls.filter(c => c.outcome === "returned").length} flow calls returned</b>
      <b>${trace.debt.findings.length} debt findings</b></div>
      <p>Valid inputs · ${probes.returned} returned · ${probes.denied} denied · ${probes.declaredErrors} declared errors</p>
      <p>${gap && !gap.observed ? "The agent got a success reply. The screen never read the item back before the next write." : "Inspect the observed sequence."}</p>
    </div>
    <h3>After <span>Check what the screen sees</span></h3>
    <div class="box ${verdict}">
      <div class="steps">${steps.join("")}</div>
      <div class="result"><b>${verdict.toUpperCase()}</b>
        ${verdict === "inconclusive" ? "Insufficient observations." : "Expected the same item to be complete in both the reply and the list."}</div>
    </div>
    <p class="note">The shared <code>todos</code> resource suggested the read. The app supplied the expectation.</p>
    <details><summary>Inspect the library result</summary><pre>${escape(JSON.stringify(run, null, 2))}</pre></details>
  </section>`;
}

console.log(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Todo · completion check</title>
<style>
:root{color-scheme:light dark;--ok:var(--success,light-dark(#176845,#74d6b2));--bad:var(--destructive,light-dark(#ac3727,#fe9187));--line:var(--border,light-dark(#dedee4,#42424b));--quiet:var(--muted-foreground,light-dark(#5c606d,#b5b6c1))}
*{box-sizing:border-box}body{max-width:760px;margin:0 auto;font:14px/1.5 var(--font-sans,system-ui);color:var(--foreground,CanvasText)}
input{position:absolute;opacity:0}label{cursor:pointer;display:inline-block;font-weight:550;border:1px solid var(--line);padding:6px 13px;border-radius:20px;margin-right:5px}
input:focus-visible+label{outline:2px solid var(--ring,Highlight)}
input:checked+label{background:var(--foreground,CanvasText);color:var(--background,Canvas)}
#current:checked~section:last-of-type,#lost:checked~section:first-of-type{display:none}
h3{font-size:16px;margin:20px 0 8px}h3 span{margin-left:6px;font-weight:400;color:var(--quiet)}
.box{padding:16px;border:1px solid var(--line);border-radius:var(--radius,12px)}
.metrics,.steps{display:flex;flex-wrap:wrap;gap:6px 22px}.metrics{font-size:14px}
p{margin:7px 0 0;color:var(--quiet)}.step{display:grid;gap:2px;flex:1}
small{font-size:11px;text-transform:uppercase;letter-spacing:.1em;color:var(--quiet)}
code,pre{font:13px/1.5 var(--font-mono,monospace)}strong{font-size:18px;font-weight:600}
.result{margin-top:14px;padding-top:12px;border-top:1px solid var(--line);font-size:13px}
.result b{margin-right:7px;letter-spacing:.05em}
.pass .result b,.pass .step:last-child strong{color:var(--ok)}
.fail .result b,.fail .step:last-child strong{color:var(--bad)}
.note,details{font-size:13px;margin-top:12px}summary{cursor:pointer;font-weight:550}
pre{overflow:auto;max-height:220px;padding:12px;background:var(--code-background,transparent)}
@media(max-width:510px){.steps{display:grid;gap:12px}.step{grid-template-columns:1fr auto;align-items:center}.step small{grid-column:1}.step strong{grid-row:1/3;grid-column:2}.metrics{display:grid;gap:2px}}
</style></head><body>
<input type="radio" id="current" name="store"><label for="current">Current store</label>
<input type="radio" id="lost" name="store" checked><label for="lost">Lost-write store</label>
${panel(original, generated.current, comparison.before)}
${panel(flow, generated.candidate, comparison.after)}
</body></html>`);

import { check, compare, observe } from "@foxworth/boundary/devtools";
import { verifyDirectBinding } from "@foxworth/boundary/testing";
import { current, staleBody } from "./fixture";
import { conflicts, edit, editor, reviewOnly, visibleSave } from "./behaviors";

// Keep synthetic traffic separate from normal observations. Each store starts at revision 1.
async function probes(open: typeof current) {
  const fixture = await open(() => {});
  try {
    const { ok, checkedInteractions, validCasesRun, invalidCasesRun, returned, denied, declaredErrors, skippedRequests } =
      await verifyDirectBinding(fixture.subject.binding, editor);
    return { ok, checkedInteractions, validCasesRun, invalidCasesRun, returned, denied, declaredErrors, skippedRequests };
  } finally {
    await fixture.dispose?.();
  }
}

export async function folioReport() {
  return {
    generated: { current: await probes(current), candidate: await probes(staleBody) },
    discovery: await observe(current, edit),
    repeatedConflicts: await observe(current, conflicts),
    comparison: await compare(current, staleBody, visibleSave),
    review: await check(current, reviewOnly),
  };
}

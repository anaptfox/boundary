import { isInvocationFaultLegal } from "@foxworth/boundary/program";
import { expect, it } from "vitest";
import evidence from "../conformance/v1/fault-legality.json";

it("checks the complete v1 fault legality matrix against the program validator", () => {
  expect(evidence.version).toBe(1);
  expect(evidence.cases).toHaveLength(10);
  expect(new Set(evidence.cases.map(row => row.cause)).size).toBe(10);
  for (const row of evidence.cases) {
    for (const mode of ["direct", "request"] as const) {
      const legal = (["not-started", "not-completed", "completed", "unknown"] as const)
        .filter(certainty => isInvocationFaultLegal(mode, row.cause, certainty));
      expect(legal, `${mode} ${row.cause}`).toEqual(row[mode]);
    }
  }
});

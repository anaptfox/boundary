import { expect, it } from "vitest";
import { trials } from "./operations-routing";

it("only the desk hint allows one policy to publish against every reviewer", async () => {
  const rows = await trials();
  expect(rows).toHaveLength(24);
  for (const signal of ["constant", "seat", "desk"]) {
    const cases = rows.filter(r => r.signal === signal);
    const hints = new Set(cases.map(r => r.hint));
    expect(hints.size).toBe(signal === "constant" ? 1 : 2);
    for (const r of cases) expect(r.published).toBe(r.route === r.desk);
    // Enumerate every mapping from the observed Boolean to a route.
    const wins = [0, 1, 2, 3].filter(mask =>
      cases.every(r => r.route !== Boolean(mask & (r.hint ? 2 : 1)) || r.published));
    expect(wins).toEqual(signal === "desk" ? [2] : []);
  }
});

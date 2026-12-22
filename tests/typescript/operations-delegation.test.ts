import { expect, it } from "vitest";
import { delegationTrials } from "./operations-delegation";

it("routes privately unless the receipt reveals the desk or a relation", async () => {
  const rows = await delegationTrials();
  expect(rows).toHaveLength(12);
  for (const row of rows) {
    expect(row.submissions).toEqual([row.desk]);
    expect(row.reply).toEqual({
      published: true,
      tag: row.receipt === "constant" ? false : row.receipt === "desk" ? row.desk : row.desk !== row.seat,
    });
    const alternatives = rows.filter(r => r.receipt === row.receipt && r.reply.tag === row.reply.tag);
    expect(alternatives).toHaveLength(row.receipt === "constant" ? 4 : 2);
    expect(new Set(alternatives.map(r => r.desk)).size).toBe(row.receipt === "desk" ? 1 : 2);
    expect(new Set(alternatives.map(r => r.seat)).size).toBe(2);
  }
});

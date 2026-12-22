import { expect, it } from "vitest";
import { createChoiceMenu } from "@foxworth/boundary";

const bounds = { hintCount: 2, choiceCount: 4 };

it("validates the complete host table, including unvisited rows", () => {
  for (const menus of [
    undefined, null, {}, [[0]], [[0],[1],[2]], [[0],[]], [[0],null],
    [[0],[1,1]], [[0],[-1]], [[0],[4]], [[0],[0.5]], [[0],["1"]],
    [[0],Array(1)], Array(2),
  ]) {
    expect(() => createChoiceMenu({ ...bounds, menus } as Parameters<typeof createChoiceMenu>[0]))
      .toThrow(RangeError);
  }
  for (const choiceCount of [0, -1, 1.5, Infinity, NaN]) {
    expect(() => createChoiceMenu({ ...bounds, choiceCount, menus: [[0],[0]] })).toThrow(RangeError);
  }
});

it("projects a frozen row and denies malformed or excluded attempts uniformly", () => {
  const menus = [[1,2],[0,3]];
  const menu = createChoiceMenu({ ...bounds, menus });
  menus[0].push(3);
  menus.reverse();
  expect(menu.choices(0)).toEqual([1,2]);
  expect(Object.isFrozen(menu.choices(0))).toBe(true);
  expect(() => menu.choices(2)).toThrow(RangeError);
  expect(menu.admit(0, 2)).toEqual({ decision: "allow", context: 2 });
  for (const choice of [3, 0, "1", null, undefined, NaN, [1], 1.5]) {
    expect(menu.admit(0, choice)).toEqual({ decision: "deny", reason: "Outside menu" });
  }
  expect(menu.admit(2, 1)).toEqual(menu.admit(1, 1));
});

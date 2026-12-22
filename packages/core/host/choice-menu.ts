import type { AuthorizedAdmissionDecision } from "./authorized";

/**
 * Experimental TypeScript host utility for dense, zero-based finite domains.
 * Supply both bounds independently of the menu. Keep this object host-side.
 * Authenticate first, then pass a host-derived hint and the actual choice.
 */
export function createChoiceMenu(options: {
  readonly hintCount: number;
  readonly choiceCount: number;
  readonly menus: readonly (readonly number[])[];
}): {
  choices(hint: number): readonly number[];
  admit(hint: number, choice: unknown): AuthorizedAdmissionDecision<number>;
} {
  const { hintCount, choiceCount, menus } = options;
  const valid = (value: unknown, limit: number): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < limit;
  if (!Number.isSafeInteger(hintCount) || hintCount < 1 ||
      !Number.isSafeInteger(choiceCount) || choiceCount < 1 ||
      !Array.isArray(menus) || menus.length !== hintCount) {
    throw new RangeError("Expected one menu per hint and positive domain sizes");
  }
  const rows: (readonly number[])[] = [];
  for (let i = 0; i < hintCount; i++) {
    const row = menus[i];
    if (!Object.hasOwn(menus, i) || !Array.isArray(row) || row.length === 0) {
      throw new RangeError("Expected a nonempty menu");
    }
    const seen = new Set<number>();
    for (let j = 0; j < row.length; j++) {
      const choice: unknown = row[j];
      if (!Object.hasOwn(row, j) || !valid(choice, choiceCount) || seen.has(choice)) {
        throw new RangeError("Expected distinct choices in range");
      }
      seen.add(choice);
    }
    rows.push(Object.freeze([...seen]));
  }
  const choices = (hint: number) => {
    if (!valid(hint, hintCount)) throw new RangeError("Unknown hint");
    return rows[hint];
  };
  return Object.freeze({
    choices,
    admit(hint: number, choice: unknown): AuthorizedAdmissionDecision<number> {
      return valid(hint, hintCount) && valid(choice, choiceCount) && rows[hint].includes(choice)
        ? { decision: "allow", context: choice }
        : { decision: "deny", reason: "Outside menu" };
    },
  });
}

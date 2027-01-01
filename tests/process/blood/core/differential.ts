// Compare both directions in all three schema positions, separately from the reviewed vectors.
import assert from "node:assert/strict";
import {
  contractCompatibility, validatePortableSchema, validateSchemaValue,
  type InteractionContract, type JsonSchema,
} from "@foxworth/boundary/program";

type Pair = readonly [JsonSchema, JsonSchema];
const string = { type: "string" };
const short = { ...string, maxLength: 6 };
const num = { type: "number" };
const int = { type: "integer" };
const flag = { type: "boolean" };
const nil = { type: "null" };
const any = (...anyOf: JsonSchema[]) => ({ anyOf });
const one = (...oneOf: JsonSchema[]) => ({ oneOf });
const tuple = (prefixItems: JsonSchema[], items: JsonSchema | false = false) =>
  ({ type: "array", prefixItems, items });
const array = (items: JsonSchema) => ({ type: "array", items });
const record = (additionalProperties: JsonSchema | boolean, propertyNames: JsonSchema = string) =>
  ({ type: "object", propertyNames, additionalProperties });
const named = (name: string, schema: JsonSchema, additionalProperties: JsonSchema | boolean = false) =>
  ({ type: "object", properties: { [name]: schema }, additionalProperties });
const lower = { ...string, pattern: "^[a-z]+$" };
const pair = tuple([int, string]);
const nullable = any(string, nil);
const groups: Record<string, Pair[]> = {
  alternatives: [
    [any(num, flag, nil), any(int, nil)],
    [one(string, num, flag), short],
    [one(num, int), { ...num, minimum: 7 }],
    [one(num, { minimum: 0 }), int],
    [one(num, int, string), short],
    [any(string, flag), one(short, flag)],
    [{ allOf: [string, { minLength: 2 }] }, { ...string, minLength: 4 }],
    [one(flag, num), any(int, flag)],
  ],
  positions: [
    [pair, { ...tuple([int, flag], num), maxItems: 1 }],
    [pair, { ...tuple([int, flag], num), maxItems: 2 }],
    [tuple([num], string), tuple([int, short, string])],
    [tuple([num], string), tuple([int, short], num)],
    [{ type: "array", maxItems: 2 }, pair],
    [{ ...array(string), minItems: 1 }, { ...tuple([short]), minItems: 1 }],
    [{ type: "array", items: false }, { ...array(num), maxItems: 0 }],
    [{ ...array(num), uniqueItems: true }, tuple([int], int)],
  ],
  records: [
    [named("note", string, true), record(short)],
    [named("note", string, true), record(num)],
    [named("Code", string, true), record(num, lower)],
    [record(num, lower), named("price", int)],
    [record(num, lower), named("Price", int)],
    [record(num, { ...string, minLength: 1 }), record(int, { minLength: 3 })],
    [record(string), named("status", short, num)],
    [named("count", num), { ...named("count", int), required: ["count"] }],
  ],
  nested: [
    [array(nullable), tuple([nil, short, string])],
    [named("point", tuple([num, num])), named("point", tuple([int, int]))],
    [record(nullable, lower), named("status", nil)],
    [named("labels", record(num)), named("labels", record(string))],
    [array(record(any(num, string))), array(record(one(int, short)))],
    [any(tuple([flag]), record(array(int))), named("items", tuple([int, int]))],
    [tuple([nullable], any(flag, nil)), tuple([nil, flag, num])],
    [named("payload", one(num, int)), named("payload", { ...num, maximum: 10 })],
  ],
};

// The finite matcher intentionally cannot handle these. Running the same
// matrices through the wrong op must make the production check fail.
const productionGroups: Record<string, Pair[]> = {
  numbers: [
    [{ ...num, minimum: 0.125 }, { ...int, minimum: 1 }],
    [{ ...num, exclusiveMaximum: -0.25 }, { ...num, exclusiveMaximum: -0.5 }],
    [{ minimum: 1.0000000000000002 }, { minimum: 1 }],
    [{ maximum: 1e20 }, { maximum: 1e21 }],
    [{ enum: [1, 10], minimum: 5 }, { enum: [1], minimum: 5 }],
    [{ enum: [true, null, 3, { id: 1 }] }, { const: { id: 1 } }],
    [{ const: null }, { enum: [null] }],
    [{ type: "array", maxItems: 1e20 }, { type: "array", maxItems: 1e19 }],
  ],
  boundaries: [
    [record(num, { pattern: "^[A-Za-z][A-Za-z0-9_-]{0,31}$" }), named("a-9", int)],
    [record(num, { pattern: "^.$" }), named("🌱", int)],
    [record(num, { pattern: "^.$" }), named("🌱x", int)],
    [record(num, { not: { const: "bad" } }), named("bad", int)],
    [named("note", string, true), record(num, { anyOf: [{ const: "a" }, { const: "b" }] })],
    [any({ const: null }, { enum: [true, false] }), any({ const: true }, { const: null })],
    [one({ ...num, minimum: 0.5 }, { ...num, maximum: 0.25 }), { ...num, minimum: 1.5 }],
    [string, { ...string, not: { const: "x" } }],
    [{ ...num, not: { const: 1 } }, { ...num, not: { const: 2 } }],
  ],
};

const fields = ["inputSchema", "outputSchema", "errorSchema"] as const;
const base: InteractionContract = {
  version: 1, id: "probe.inspect", reads: [], changes: [], inputSchema: {}, outputSchema: {},
};
export function compareWithTypeScript(
  profile: "compat" | "checked-compat",
  run: (op: string, value: unknown) => string,
) {
  const seen = new Set<string>();
  let accepted = 0;
  const matrix = profile === "checked-compat" ? { ...groups, ...productionGroups } : groups;
  for (const [group, pairs] of Object.entries(matrix)) {
    for (const [index, [a, b]] of pairs.entries()) {
      validatePortableSchema(a);
      validatePortableSchema(b);
      for (const [left, right] of [[a, b], [b, a]] as const) {
        for (const field of fields) {
          const expected = { ...base, [field]: left };
          const offered = { ...base, [field]: right };
          const input = JSON.stringify({ expected, offered });
          assert(!seen.has(input), "duplicate generated comparison");
          seen.add(input);
          const reference = contractCompatibility(expected, offered).compatible;
          if (reference) accepted++;
          const result = run(profile, { expected, offered });
          assert.equal(result, String(reference), [group, index, field, input].join(" "));
        }
      }
    }
  }
  assert.equal(seen.size, profile === "checked-compat" ? 294 : 192);
  assert(accepted > 0 && accepted < seen.size);
  console.log("Blood", profile, "matched TypeScript on", seen.size, "additional compatibility comparisons");
}

export function checkPatternValues(run: (op: string, value: unknown) => string) {
  const strings = ["", "a", "ab", "é", "🌱", "a🌱", "é-x", "Aa_1", "b", "aaab", "\n", "\r", "\u2028", "\u2029"];
  const simple = [
    "^.$", "a.", "^.{1,2}$", "^a{2,}b?", "a{0}", "^[a-z]{0,2}a*b$", "^[A-Za-z][A-Za-z0-9_-]{0,31}$",
  ];
  const profiles: [string, string[]][] = [
    ...simple.map((pattern): [string, string[]] => [pattern, strings]),
    ["^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$",
      ["550e8400-e29b-41d4-a716-446655440000", "00000000-0000-0000-0000-000000000000",
        "ffffffff-ffff-ffff-ffff-ffffffffffff", "550e8400-e29b-91d4-a716-446655440000", "not-a-uuid"]],
    ["^(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$",
      ["alice.smith+dev@example.com", "user@a.b.co", "a@b.c", "@example.com", "a@-domain.org", "bad..name@domain.com"]],
    ["^(?:🌱|é){2,3}$", ["🌱é", "🌱é🌱", "🌱", "🌱🌱🌱🌱"]],
    ["^(a|aa|)*?b$", ["aaaaab", "aaaaa", "b", ""]],
    ["^a|b$", ["abc", "cba", "cb", "b\n", ""]],
    ["^(?:\\x61|\\u00e9|.)$", ["a", "é", "🌱", "\u2028", "\u2029"]],
    ["^\\s+$", ["\uFEFF", "\u00A0", "\u0085", "\u2002", "\u2028", "\u2029", "x"]],
    ["^[^\\W\\d]+$", ["abc_", "a1", "🌱", "\n"]],
    ["^[]$", ["", "a", "]"]],
    ["^[^]$", ["", "a", "\n", "\u2028"]],
    ["\\bword\\b", ["word", "a word b", "awordb", "word!", ""]],
    ["\\B", ["", "a", "é", " a"]],
    ["(?=ok)ok", ["ok", "no", "xok"]],
    ["(?!no)ok", ["ok", "no"]],
    ["(?<=a)b", ["ab", "cb", "b"]],
    ["(?<!a)b", ["cb", "ab", "b"]],
    ["(a)\\1", ["aa", "ab", "a"]],
    ["^(a+)\\1$", ["aa", "aaaa", "aaa", "a"]],
    ["^(a|ab)\\1$", ["abab", "aa", "ab", "aba"]],
    ["(?<n>a)\\k<n>", ["aa", "ab"]],
    ["^\\p{L}+$", ["é中", "A", "é1", "٣"]],
    ["\\p{Nd}", ["3", "٣", "a"]],
    ["^[\\p{L}\\p{N}]+$", ["A1é٣", "A-1"]],
    ["^\\P{ASCII}$", ["é", "a", "🌱"]],
    ["^\\u{1F331}$", ["🌱", "a"]],
    ["(?=(a))\\1", ["a", "b"]],
  ];
  for (const [pattern, samples] of profiles) {
    const schema = { type: "string", pattern };
    validatePortableSchema(schema);
    assert.equal(run("schema", schema), "true", pattern);
    for (const value of samples) {
      const expected = validateSchemaValue(schema, value).length === 0;
      assert.equal(run("value", { schema, value }), String(expected), JSON.stringify({ pattern, value }));
    }
  }
}

// Compare both directions in all three schema positions, separately from the reviewed vectors.
import assert from "node:assert/strict";
import {
  contractCompatibility, validatePortableSchema,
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

const fields = ["inputSchema", "outputSchema", "errorSchema"] as const;
const base: InteractionContract = {
  version: 1, id: "probe.inspect", reads: [], changes: [], inputSchema: {}, outputSchema: {},
};
export function compareWithTypeScript(
  compare: (expected: InteractionContract, offered: InteractionContract) => string,
) {
  const seen = new Set<string>();
  let accepted = 0;
  for (const [group, pairs] of Object.entries(groups)) {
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
          const result = compare(expected, offered);
          assert.equal(result, String(reference), [group, index, field, input].join(" "));
        }
      }
    }
  }
  assert.equal(seen.size, 192);
  assert(accepted > 0 && accepted < seen.size);
  console.log("Blood matched TypeScript on", seen.size, "additional compatibility comparisons");
}

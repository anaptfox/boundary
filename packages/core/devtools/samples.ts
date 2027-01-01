import { generateValidSamples } from "@foxworth/boundary/testing";
import { validateSchemaValue, type JsonSchema, type JsonValue } from "@foxworth/boundary/program";

export function object(value: JsonValue | undefined): value is JsonSchema {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function required(schema: JsonSchema, key: string) {
  if (!Array.isArray(schema.required) || !schema.required.includes(key) || !object(schema.properties)) return;
  const property = schema.properties[key];
  return object(property) ? property : undefined;
}

export class UnsupportedSample extends Error {}

/** Separate equal placeholders without changing fixed values or violating sibling constraints. */
export function sample(schema: JsonSchema): JsonValue {
  const value = generateValidSamples(schema, { maxSamples: 1 })[0];
  if (value === undefined) throw new UnsupportedSample("No valid synthetic input for readback");
  if (!object(value)) return value;
  let result = value;
  for (const [key, original] of Object.entries(value)) {
    if (key === "id" || typeof original !== "string" ||
        !Object.entries(value).some(([other, item]) => other !== key && item === original)) continue;
    for (const text of ["sample " + key, key, key[0]]) {
      if (!text || Object.values(result).includes(text)) continue;
      const next = { ...result, [key]: text };
      if (validateSchemaValue(schema, next).length) continue;
      result = next;
      break;
    }
  }
  return result;
}

export type ReadbackSample =
  | { source: "none"; lookup?: JsonValue }
  | { source: "schema"; value: JsonValue; lookup?: JsonValue }
  | { source: "listed-id" }
  | { source: "current-revision"; draft: JsonSchema };

/** Record data and preconditions only. No generated calls execute while planning. */
export function planSample(
  write: JsonSchema | undefined, read: JsonSchema | undefined, target: JsonSchema, list: boolean,
): ReadbackSample {
  const lookup = read ? sample(read) : undefined;
  if (!write) return { source: "none", lookup };
  const value = sample(write);
  const writeId = required(write, "id");
  const targetId = required(target, "id");
  if (object(value) && writeId && targetId && writeId.type === targetId.type) {
    if (list && !read && Object.keys(value).length === 1 &&
        (writeId.type === "integer" || writeId.type === "string") &&
        writeId.const === undefined && writeId.enum === undefined) {
      return { source: "listed-id" };
    }
    if (!list && read && object(lookup) && Object.keys(lookup).length === 1 && required(read, "id") &&
        value.id === lookup.id && required(write, "expectedRevision")?.type === "integer" &&
        required(target, "revision")?.type === "integer") {
      const { expectedRevision: _, ...draft } = value;
      return { source: "current-revision", draft };
    }
  }
  return { source: "schema", value, lookup };
}

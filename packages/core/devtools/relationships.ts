import { jsonEquals, type JsonObject, type JsonValue } from "@foxworth/boundary/program";
import { object } from "./samples";

/** Fixture-local snapshots. Only field names and relationship results leave the probe. */
export type Observation = {
  input: JsonValue | undefined;
  before: JsonValue;
  reply: JsonValue;
  after: JsonValue;
};

function index(rows: JsonValue) {
  if (!Array.isArray(rows)) return;
  const byId = new Map<JsonValue, JsonObject>();
  for (const row of rows) {
    if (!object(row) || (typeof row.id !== "number" && typeof row.id !== "string") || byId.has(row.id)) return;
    byId.set(row.id, row);
  }
  return byId;
}

function read(value: JsonValue, id: JsonValue) {
  return object(value) ? value : index(value)?.get(id);
}

/** Separate disagreement between callers from inferred request relationships. */
export function infer({ input, reply, after }: Observation, fields: readonly string[]) {
  if (!object(reply)) return { agreement: [...fields], inferred: [] };
  const seen = read(after, reply.id);
  const agreement = fields.filter(key => !seen || seen[key] !== reply[key]);
  const inferred: string[] = [];
  if (object(input)) {
    const requested = fields.includes("id") && Object.hasOwn(input, "id") ? read(after, input.id) : seen;
    for (const key of fields) {
      if (key === "id") {
        if (Object.hasOwn(input, key) && (input.id !== reply.id || requested?.id !== input.id)) inferred.push(key);
      } else if (typeof input[key] === "string" && requested?.[key] !== input[key]) {
        inferred.push(key);
      }
    }
  }
  return { agreement, inferred };
}

function changedFields(a: JsonObject, b: JsonObject) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter(key => !Object.hasOwn(a, key) || !Object.hasOwn(b, key) || !jsonEquals(a[key], b[key])).sort();
}

/** Compare all visible rows, ignoring ordering only when IDs identify rows uniquely. */
export function effects(a: JsonValue, b: JsonValue): string[] {
  if (object(a) && object(b)) return changedFields(a, b);
  const left = index(a), right = index(b);
  if (!left || !right) return jsonEquals(a, b) ? [] : ["value"];
  const changed = new Set<string>();
  if (left.size !== right.size) changed.add("membership");
  for (const [id, row] of left) {
    const other = right.get(id);
    if (!other) changed.add("membership");
    else for (const key of changedFields(row, other)) changed.add(key);
  }
  return [...changed].sort();
}

function tracks({ before, input, after }: Observation, field: string) {
  if (!object(input) || !Object.hasOwn(input, field)) return false;
  if (field !== "id") return read(after, input.id)?.[field] === input[field];
  const left = index(before), right = index(after);
  if (!left || !right || left.size !== right.size || !left.has(input.id)) return false;
  for (const [id, row] of left) {
    const other = right.get(id);
    if (!other) return false;
    const changed = !jsonEquals(row, other);
    if (changed !== (id === input.id)) return false;
  }
  return true;
}

/** Evidence from one controlled variation, never an assertion about business intent. */
export function learning(base: Observation, variant: Observation, field: string) {
  const affected = effects(base.after, variant.after);
  const inputs = object(base.input) && object(variant.input) ? changedFields(base.input, variant.input) : [];
  const follows = inputs.length === 1 && inputs[0] === field && !effects(base.before, variant.before).length &&
    tracks(base, field) && tracks(variant, field);
  return { affected, follows };
}

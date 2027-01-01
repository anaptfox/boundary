import { DeclaredInteractionError, InteractionFault } from "@foxworth/boundary";
import {
  canonicalJson, jsonEquals, normalizeJson, validateSchemaValue,
  type JsonSchema, type JsonValue,
} from "@foxworth/boundary/program";
import { observe, type DevToolsTrace, type OpenFixture } from "./behavior";
import type { PlannedReadback } from "./drafts";
import { object } from "./samples";
import { effects, infer, learning, type Observation } from "./relationships";
import type { Caller } from "./fixture";

export type Cases = OpenFixture<Record<string, Caller>>;

type Failure = {
  reason: "contract-mismatch" | "state-mismatch" | "invalid-input" | "incomplete-trace" |
    "unstable-baseline" | "unsupported-sample" | "declared-error" | "denied" | "fault";
  code?: string;
  certainty?: InteractionFault["certainty"] | "completed";
};
type Trial = {
  observation: Observation;
  schema?: JsonSchema;
  visible: string[];
  replyFields: string[];
  repeat?: { changed: string[] } | Failure;
};
type Attempt = Trial | Failure;

function failure(error: unknown): Failure {
  if (error instanceof DeclaredInteractionError) {
    return { reason: "declared-error", code: error.code, certainty: "completed" };
  }
  if (error instanceof InteractionFault) {
    return { reason: error.cause === "denied" ? "denied" : "fault", certainty: error.certainty };
  }
  throw error;
}

function properties(schema: JsonSchema) {
  const target = schema.type === "array" ? schema.items : schema;
  return object(target) && object(target.properties) ? Object.keys(target.properties) : [];
}

function canonicalRows(value: JsonValue): JsonValue {
  if (!Array.isArray(value) || !value.every(row => object(row) && ["string", "number"].includes(typeof row.id))) return value;
  const keys = value.map(row => canonicalJson(row.id));
  if (new Set(keys).size !== keys.length) return value;
  return [...value].sort((a, b) => {
    const x = canonicalJson(a.id), y = canonicalJson(b.id);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

// Never surface fixture values or dynamic keys. Membership is an observation about a collection.
function names(fields: string[], visible: string[]) {
  return [...new Set(fields.map(key => visible.includes(key) || key === "membership" ? key : "value"))].sort();
}

function resolve(caller: Caller, alias: string, interaction: string) {
  const manifest = caller.binding.manifest;
  const entry = manifest.interactions.find(i => i.alias === alias && i.interactionId === interaction && i.mode === "direct");
  const contract = manifest.expectedProgram.interactions.find(i => i.contract.id === interaction)?.contract;
  if (!entry || !contract || !caller.direct || !Object.hasOwn(caller.direct, alias)) return;
  const fn = (caller.direct as Record<string, unknown>)[alias];
  if (typeof fn !== "function") return;
  return {
    input: entry.inputArity ? contract.inputSchema : undefined,
    output: contract.outputSchema,
    async call(input?: JsonValue) {
      const args = entry.inputArity ? [input, ...caller.contextArgs] : caller.contextArgs;
      return normalizeJson(await Reflect.apply(fn, caller.direct, args));
    },
  };
}

function valid(schema: JsonSchema | undefined, input?: JsonValue) {
  return schema ? input !== undefined && !validateSchemaValue(schema, input).length : input === undefined;
}

function seed(draft: PlannedReadback, before: JsonValue): JsonValue | undefined {
  const sample = draft.sample;
  switch (sample.source) {
    case "listed-id": {
      const row = Array.isArray(before) && (before[1] ?? before[0]);
      return object(row) && row.id !== undefined ? { id: row.id } : undefined;
    }
    case "current-revision":
      return object(before) && typeof before.revision === "number"
        ? { ...sample.draft, expectedRevision: before.revision } : undefined;
    case "schema": return sample.value;
    case "none": return undefined;
  }
}

async function trial(
  open: Cases, anchor: DevToolsTrace, draft: PlannedReadback,
  options: { match?: Observation; repeat?: boolean } = {},
): Promise<Attempt> {
  const { pair, sample } = draft;
  const expected = [pair.read, pair.after, pair.read];
  let result: Attempt = { reason: "contract-mismatch" };
  const trace = await observe(open, async callers => {
    const entries = Object.entries(callers);
    if (entries.length !== Object.keys(anchor.programs).length || entries.some(([name, caller]) =>
      caller.binding.manifest.actualProgramDigest !== anchor.programs[name] ||
      caller.binding.manifest.projectionDigest !== anchor.projections[name])) return;
    const writer = resolve(callers[pair.after.caller], draft.writeAlias, pair.after.interaction);
    const reader = resolve(callers[pair.read.caller], draft.readAlias, pair.read.interaction);
    if (!writer || !reader) return;
    const lookup = sample.source === "current-revision" ? { id: sample.draft.id }
      : sample.source === "listed-id" ? undefined : sample.lookup;
    result = { reason: "invalid-input" };
    if (!valid(reader.input, lookup)) return;
    const read = async () => canonicalRows(await reader.call(lookup));
    try {
      const before = await read();
      if (options.match && !jsonEquals(before, options.match.before)) {
        result = { reason: "state-mismatch" };
        return;
      }
      const input = options.match ? options.match.input : seed(draft, before);
      if (!valid(writer.input, input)) return;
      const reply = await writer.call(input);
      const after = await read();
      const visible = properties(reader.output);
      result = { observation: { input, before, reply, after }, schema: writer.input,
        visible, replyFields: properties(writer.output) };
      if (!options.repeat) return;
      const next = sample.source === "current-revision" ? seed(draft, after) : input;
      if (!valid(writer.input, next)) return;
      expected.push(pair.after);
      await writer.call(next);
      expected.push(pair.read);
      result.repeat = { changed: names(effects(after, await read()), visible) };
    } catch (error) {
      // A repeat can legitimately hit a uniqueness constraint. Keep the original evidence.
      if ("observation" in result) result.repeat = failure(error);
      else result = failure(error);
    }
  });
  if ("reason" in result) return result;
  const repeat = (result as Trial).repeat;
  const last = repeat && "reason" in repeat ? repeat.reason : "returned";
  if (!trace.complete || trace.calls.length !== expected.length || trace.calls.some((call, index) =>
    call.outcome !== (index === expected.length - 1 ? last : "returned") ||
    call.caller !== expected[index].caller || call.interaction !== expected[index].interaction)) {
    return { reason: "incomplete-trace" };
  }
  return result;
}

// Change one field at a time. An ID must come from another seeded row, never a guess.
function alternatives(draft: PlannedReadback, base: Trial) {
  const { before, input } = base.observation;
  const result: { field: string; input: JsonValue }[] = [];
  if (!object(input) || !base.schema) return result;
  for (const field of draft.fields) {
    const original = input[field];
    if (original === undefined) continue;
    const candidates = field === "id"
      ? draft.sample.source === "listed-id" && Array.isArray(before) ? before.filter(object).map(row => row.id) : []
      : typeof original === "string" ? [original + " 2", "other " + field, "b", "a"] : [];
    for (const value of candidates) {
      if (value === undefined || value === original || Object.values(input).includes(value)) continue;
      const next = { ...input, [field]: value };
      if (!valid(base.schema, next)) continue;
      result.push({ field, input: next });
      break;
    }
  }
  return result;
}

type Sample = ({ status: "inconclusive" } & Failure) | {
  status: "observed" | "same" | "different";
  changed: string[];
  disagreements: string[] | null;
  inputMismatches: string[];
  difference?: { reply: string[]; read: string[] };
  repeat?: Trial["repeat"];
};
type Variation = Sample & { field: string; affected?: string[]; follows?: boolean };
export type ProbeCase = {
  id: string;
  status: Sample["status"];
  sample: Sample;
  variations: Variation[];
  reason?: Failure["reason"] | "no-transition" | "reply-changed" | "read-changed" |
    "reply-and-read-changed" | "reply-disagrees" | "check-input";
};

function describe(draft: PlannedReadback, actual: Trial, reference?: Trial): Sample {
  const { observation, visible, repeat } = actual;
  const { agreement, inferred } = infer(observation, draft.fields);
  const evidence = {
    changed: names(effects(observation.before, observation.after), visible),
    disagreements: draft.fields.length ? agreement : null,
    inputMismatches: inferred,
    ...(repeat && { repeat }),
  };
  if (!reference) return { status: "observed", ...evidence };
  const before = reference.observation;
  const reply = names(effects(before.reply, observation.reply), actual.replyFields);
  const read = names(effects(before.after, observation.after), visible);
  return { status: reply.length || read.length ? "different" : "same", difference: { reply, read }, ...evidence };
}

// One case has one ID, including all its variations. Only field names leave the trial.
function summarize(id: string, sample: Sample, variations: Variation[]): ProbeCase {
  const result = { id, sample, variations };
  const all = [sample, ...variations];
  const changed = all.flatMap(s => s.status === "different" ? [s] : []);
  if (changed.length) {
    const reply = changed.some(s => s.difference?.reply.length);
    const read = changed.some(s => s.difference?.read.length);
    return { ...result, status: "different", reason: reply && read ? "reply-and-read-changed"
      : reply ? "reply-changed" : "read-changed" };
  }
  for (const s of all) {
    if (s.status === "inconclusive") return { ...result, status: s.status, reason: s.reason };
    if (s.repeat && "reason" in s.repeat && s.repeat.reason !== "declared-error") {
      return { ...result, status: "inconclusive", reason: s.repeat.reason };
    }
  }
  const status = sample.status;
  if (all.some(s => s.status !== "inconclusive" && s.disagreements?.length)) {
    return { ...result, status, reason: "reply-disagrees" };
  }
  if (all.some(s => s.status !== "inconclusive" && s.inputMismatches.length)) {
    return { ...result, status, reason: "check-input" };
  }
  if (!all.some(s => s.status !== "inconclusive" && s.changed.length)) {
    return { ...result, status: "inconclusive", reason: "no-transition" };
  }
  return { ...result, status };
}

export async function probeCase(
  trace: DevToolsTrace, draft: PlannedReadback, baseline: Cases, candidate?: Cases,
): Promise<ProbeCase> {
  async function measure(base: Attempt): Promise<{ sample: Sample; actual?: Trial }> {
    if ("reason" in base) return { sample: { status: "inconclusive", ...base } };
    if (!candidate) return { sample: describe(draft, base), actual: base };
    const match = base.observation;
    const replay = await trial(baseline, trace, draft, { match });
    if ("reason" in replay || !jsonEquals(match.after, replay.observation.after) ||
        !jsonEquals(match.reply, replay.observation.reply)) {
      return { sample: { status: "inconclusive", reason: "unstable-baseline" } };
    }
    const actual = await trial(candidate, trace, draft, { match });
    if ("reason" in actual) return { sample: { status: "inconclusive", ...actual } };
    return { sample: describe(draft, actual, base), actual };
  }

  const base = await trial(baseline, trace, draft, { repeat: !candidate });
  const first = await measure(base);
  const variations: Variation[] = [];
  if ("observation" in base && first.actual && !(base.repeat && "reason" in base.repeat &&
      base.repeat.reason !== "declared-error")) {
    for (const { field, input } of alternatives(draft, base)) {
      const match = { ...base.observation, input };
      const next = await measure(await trial(baseline, trace, draft, { match }));
      if (!next.actual) {
        variations.push({ ...next.sample, field });
        if (next.sample.status === "inconclusive" && next.sample.certainty === "unknown") break;
        continue;
      }
      const { affected, follows } = learning(first.actual.observation, next.actual.observation, field);
      variations.push({ ...next.sample, field, affected: names(affected, next.actual.visible), follows });
    }
  }
  return summarize(draft.id, first.sample, variations);
}

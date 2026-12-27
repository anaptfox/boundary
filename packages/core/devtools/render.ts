import type { JsonValue } from "@foxworth/boundary/program";
import type { OpenFixture } from "./behavior";
import { planReadbacks, type PlannedReadback, type ReadbackPlan } from "./drafts";
import type { ReadbackSample } from "./samples";

export type ReadbackRenderOptions = { fixtureModule?: string; fixtureExport?: string };
export type SampleSource = ReadbackSample["source"];
export type ReadbackDraft = PlannedReadback & { sampleSource: SampleSource; source: string };

function identifier(name: string): string {
  if (!/^[a-zA-Z_$][a-zA-Z_$0-9]*$/u.test(name) || name === "__proto__") {
    throw new Error("Rendering requires simple caller, alias, export and field names");
  }
  return name;
}

function literal(value: JsonValue): string {
  const source = JSON.stringify(value);
  if (source.includes('"__proto__":')) throw new Error("Unsupported input property");
  return source;
}

function call(caller: string, alias: string, input?: string) {
  const target = "app." + identifier(caller);
  const args = input === undefined ? [] : [input];
  args.push("..." + target + ".contextArgs");
  return target + ".direct." + identifier(alias) + "(" + args.join(", ") + ")";
}

function renderCase(draft: PlannedReadback): string {
  const { pair, sample, fields, matchById } = draft;
  const id = literal(draft.id);
  const read = (input?: string) => call(pair.read.caller, draft.readAlias, input);
  const hasInput = sample.source !== "none";
  const factory = hasInput ? "sampledReadback" : "readbackTest";
  const parameters = sample.source === "listed-id" ? "app: Subject, matches" : "app: Subject";
  const lines = ["  " + id + ": " + factory + "(" + id + ", async (" + parameters + ") => {"];
  let lookup: string | undefined;
  switch (sample.source) {
    case "listed-id":
      lines.push(
        "    const rows = await " + read() + ";",
        "    const target = matches ? rows.find(row => matches(row)) : rows[1] ?? rows[0];",
        '    if (!target && !matches) throw new Error("Readback needs a seeded row");',
        "    return target;",
      );
      break;
    case "current-revision":
      lines.push(
        "    const draft = " + literal(sample.draft) + " as const;",
        "    const previous = await " + read("{ id: draft.id }") + ";",
        "    return { previous, input: { ...draft, expectedRevision: previous.revision } };",
      );
      lookup = "{ id: input.id }";
      break;
    case "schema":
    case "none":
      if (sample.source === "schema") {
        lines.push("    return " + literal(sample.value) + (sample.value === null ? "" : " as const") + ";");
      }
      if (sample.lookup !== undefined) lookup = literal(sample.lookup);
      break;
  }
  if (sample.source === "listed-id") {
    lines.push("  }, async (app, target) => {", "    const input = { id: target.id };");
  } else if (sample.source === "current-revision") {
    lines.push("  }, async (app, { input }) => {");
  } else if (hasInput) {
    lines.push("  }, async (app, input) => {");
  }
  lines.push("    const reply = await " + call(pair.after.caller, draft.writeAlias, hasInput ? "input" : undefined) + ";");
  lines.push("    const " + (matchById ? "rows" : "seen") + " = await " + read(lookup) + ";");
  if (matchById) lines.push("    const seen = rows.find(row => row.id === reply.id);");
  lines.push("    return { " + (hasInput ? "input, " : "") + "reply, seen };");
  if (fields.length) {
    lines.push("  }, {");
    for (const key of fields.map(identifier)) lines.push("    " + key + ": ({ reply, seen }) => seen?." + key + " === reply." + key + ",");
    lines.push("  }),");
  } else {
    lines.push("  }), // Supply an expectation. No comparable fields.");
  }
  return lines.join("\n");
}

function moduleSource(drafts: readonly ReadbackDraft[], options: ReadbackRenderOptions) {
  if (!drafts.length) return "";
  const factories = new Set(drafts.map(d => d.sampleSource === "none" ? "readbackTest" : "sampledReadback"));
  const fixture = identifier(options.fixtureExport ?? "current");
  return [
    "// Generated from declared contracts and call order. Review inputs and assertions.",
    'import { ' + [...factories].sort().join(", ") + ', type FixtureSubject } from "@foxworth/boundary/devtools";',
    "import type { " + fixture + " as fixture } from " + literal(options.fixtureModule ?? "./fixture") + ";",
    "type Subject = FixtureSubject<typeof fixture.cases>;",
    "",
    "export const readbacks = {",
    ...drafts.map(draft => draft.source),
    "} as const;",
    "",
  ].join("\n");
}

function renderDraft(draft: PlannedReadback): ReadbackDraft {
  return { ...draft, sampleSource: draft.sample.source, source: renderCase(draft) };
}

/** Render a reviewed plan without opening a fixture or touching the filesystem. */
export function renderReadbacks(plan: ReadbackPlan, options: ReadbackRenderOptions = {}): string {
  return moduleSource(plan.drafts.map(renderDraft), options);
}

/** Convenience for tools that want both the plan and TypeScript in one step. */
export async function draftReadbacks<App>(
  open: OpenFixture<App>,
  exercise: (app: App) => Promise<unknown>,
  options: ReadbackRenderOptions & { capacity?: number } = {},
) {
  const plan = await planReadbacks(open, exercise, options);
  const drafts = plan.drafts.map(renderDraft);
  return { trace: plan.trace, drafts, source: moduleSource(drafts, options) };
}

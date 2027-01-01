import { object, planSample, UnsupportedSample, type ReadbackSample } from "./samples";
import type { JsonSchema, JsonValue, ProjectionBindingManifest } from "@foxworth/boundary/program";
import { observe, type Behavior, type DevToolsTrace, type OpenFixture, type Readback } from "./behavior";

export type ReadbackChecks<T> = Readonly<Record<string, (result: T) => boolean>>;

export type ReadbackTest<App, Result, Input = void> = Readonly<{
  id: string;
  suggested?: Behavior<App>;
  /** Add independent expectations to the suggested field comparisons. */
  expect(checks: ReadbackChecks<Result>, setup?: (app: App, input: Input) => Promise<void>): Behavior<App>;
}>;

/** Run only on disposable fixtures. Keep replies local and emit named booleans. */
export function readbackTest<App, Result>(
  id: string,
  exercise: (app: App) => Promise<Result>,
  suggestions?: ReadbackChecks<Result>,
): ReadbackTest<App, Result> {
  const test = sampledReadback(id, async (_app: App) => null, exercise, suggestions);
  return { ...test, expect: (checks, setup) => test.expect(checks, setup && (app => setup(app))) };
}

/** Resolve the input inside this case, before any application-specific setup. */
export function sampledReadback<App, Input extends JsonValue, Result>(
  id: string,
  prepare: (app: App, matches?: (input: JsonValue) => boolean) => Promise<Input | undefined>,
  exercise: (app: App, input: Input) => Promise<Result>,
  suggestions?: ReadbackChecks<Result>,
): ReadbackTest<App, Result, Input> {
  function rule(name: string, checks: ReadbackChecks<Result>, setup?: (app: App, input: Input) => Promise<void>): Behavior<App> {
    const entries = Object.entries(checks);
    if (!entries.length) throw new Error("A readback needs at least one expectation");
    return {
      id: name,
      expected: Object.freeze(Object.fromEntries(entries.map(([key]) => [key, true]))),
      async prepare(app, matches) {
        const input = await prepare(app, matches);
        if (input === undefined) return undefined;
        return {
          input,
          async run() {
            await setup?.(app, input);
            const result = await exercise(app, input);
            return Object.fromEntries(entries.map(([key, test]) => [key, test(result) === true]));
          },
        };
      },
    };
  }
  return {
    id,
    ...(suggestions ? { suggested: rule(id + "/agreement", suggestions) } : {}),
    expect(checks, setup) {
      if (!Object.keys(checks).length) throw new Error("Supply an independent expectation");
      if (suggestions && Object.keys(checks).some(key => Object.hasOwn(suggestions, key))) {
        throw new Error("An expectation cannot replace a suggested check");
      }
      return rule(id, { ...suggestions, ...checks }, setup);
    },
  };
}

export type PlannedReadback = Readonly<{
  id: string;
  pair: Readback;
  writeAlias: string;
  readAlias: string;
  sample: ReadbackSample;
  matchById: boolean;
  fields: readonly string[];
}>;

export type ReadbackPlan = Readonly<{ trace: DevToolsTrace; drafts: readonly PlannedReadback[] }>;

function direct(manifest: ProjectionBindingManifest, interaction: string) {
  const entry = manifest.interactions.find(i => i.interactionId === interaction && i.mode === "direct");
  const descriptor = manifest.expectedProgram.interactions.find(d => d.contract.id === interaction);
  if (!entry || !descriptor) throw new Error("Draft requires an offered direct call");
  return { ...entry, contract: descriptor.contract };
}

function sharedFields(write: JsonSchema, read: JsonSchema): string[] {
  const properties = write.properties, other = read.properties;
  const required = write.required, needed = read.required;
  if (!object(properties) || !object(other) || !Array.isArray(required) || !Array.isArray(needed)) return [];
  return Object.keys(properties).filter(key => {
    const a = properties[key], b = other[key];
    return required.includes(key) && needed.includes(key) && object(a) && object(b) &&
      a.type === b.type && ["integer", "number", "string", "boolean"].includes(String(a.type));
  }).sort();
}

/** Discover missing direct reads using only manifests and the supplied exercise. */
export async function planReadbacks<App>(
  open: OpenFixture<App>,
  exercise: (app: App) => Promise<unknown>,
  options: { capacity?: number } = {},
): Promise<ReadbackPlan> {
  return discoverReadbacks(open, exercise, options);
}

// Generation fills gaps. Behavioral probes also test pairs already exercised by the host.
export async function discoverReadbacks<App>(
  open: OpenFixture<App>,
  exercise: (app: App) => Promise<unknown>,
  options: { capacity?: number; includeObserved?: boolean; unsupported?: Set<string> },
): Promise<ReadbackPlan> {
  const bindings = new Map<string, ProjectionBindingManifest>();
  const trace = await observe(async tap => {
    const fixture = await open(tap);
    for (const [name, binding] of Object.entries(fixture.bindings)) bindings.set(name, binding.manifest);
    return fixture;
  }, exercise, options);
  if (!trace.complete) throw new Error("Cannot draft from an incomplete trace");
  function manifest(name: string) {
    const m = bindings.get(name);
    if (!m || m.installationDigest !== trace.installationDigest ||
        m.projectionDigest !== trace.projections[name] || m.actualProgramDigest !== trace.programs[name]) {
      throw new Error("Draft requires the observed bindings");
    }
    return m;
  }
  const drafts = new Map<string, PlannedReadback>();
  for (const pair of trace.readbacks) {
    if (pair.observed && !options.includeObserved) continue;
    const from = pair.after.caller, to = pair.read.caller;
    const write = direct(manifest(from), pair.after.interaction);
    const read = direct(manifest(to), pair.read.interaction);
    if (!write.contract.changes.length || read.contract.changes.length || from === to) {
      throw new Error("Draft requires a write and another caller's read");
    }
    const id = [from, write.alias, to, read.alias].join(".");
    if (drafts.has(id)) continue;
    const output = read.contract.outputSchema;
    const list = output.type === "array" && object(output.items);
    const target = list ? output.items as JsonSchema : output;
    const keys = sharedFields(write.contract.outputSchema, target);
    const match = list && keys.includes("id");
    const fields = list && !match ? [] : keys;
    let sample: ReadbackSample;
    try {
      sample = planSample(
        write.inputArity ? write.contract.inputSchema : undefined,
        read.inputArity ? read.contract.inputSchema : undefined, target, list,
      );
    } catch (error) {
      if (!(error instanceof UnsupportedSample) || !options.unsupported) throw error;
      options.unsupported.add(id);
      continue;
    }
    drafts.set(id, { id, pair, writeAlias: write.alias, readAlias: read.alias, sample, matchById: match, fields });
  }
  const ordered = [...drafts.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { trace, drafts: ordered };
}

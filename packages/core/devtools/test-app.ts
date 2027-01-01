import { describeActors, runActors, type Action, type Bound } from "./actors";
import type { OpenFixture } from "./behavior";
import { discoverReadbacks } from "./drafts";
import type { Caller } from "./fixture";
import { probeCase, type Cases, type ProbeCase } from "./probes";

type Roles = Record<string, Caller>;
type AppFixture<T, R extends Roles> = OpenFixture<T> & { cases: OpenFixture<R> };
type Report = {
  coverage: { planned: number; observedPairs: number; calls: number; measured: number };
  status: "no-evidence" | "review" | "observed";
  cases: ProbeCase[];
  issues: { id: string; reason: NonNullable<ProbeCase["reason"]> }[];
  rerun(id: string): Promise<ProbeCase>;
};

type TestApp<R extends Roles> = {
  run<V>(workflow: (actors: Bound<R>) => Promise<V>): Promise<V>;
  describe(action?: string): Promise<Action[]>;
  probe(): Promise<Report>;
  compare(candidate: { cases: Cases }): Promise<Report>;
};

/** Use fresh disposable fixtures. Discovery executes the supplied workflow and probes perform writes. */
export function testApp<T, R extends Roles>(
  fixture: AppFixture<T, R>, exercise: (host: T) => Promise<unknown>,
): TestApp<R> {
  async function investigate(candidate?: Cases): Promise<Report> {
    const unsupported = new Set<string>();
    const { trace, drafts } = await discoverReadbacks(fixture, exercise, { includeObserved: true, unsupported });
    const byId = new Map(drafts.map(d => [d.id, d]));
    async function rerun(id: string): Promise<ProbeCase> {
      if (unsupported.has(id)) {
        const sample = { status: "inconclusive", reason: "unsupported-sample" } as const;
        return { id, ...sample, sample, variations: [] };
      }
      const draft = byId.get(id);
      if (!draft) throw new RangeError("Unknown behavior case");
      return probeCase(trace, draft, fixture.cases, candidate);
    }
    const cases: ProbeCase[] = [];
    for (const id of [...byId.keys(), ...unsupported]) cases.push(await rerun(id));
    const issues = cases.flatMap(({ id, reason }) => reason ? [{ id, reason }] : []);
    const measured = cases.filter(c => c.status !== "inconclusive").length;
    return {
      status: !measured ? "no-evidence" : issues.length ? "review" : "observed",
      coverage: { planned: cases.length, observedPairs: trace.readbacks.filter(pair => pair.observed).length,
        calls: trace.calls.length, measured },
      cases, issues, rerun,
    };
  }
  return {
    run: workflow => runActors(fixture.cases, workflow),
    describe: action => describeActors(fixture.cases, action),
    probe: () => investigate(),
    compare: candidate => investigate(candidate.cases),
  };
}

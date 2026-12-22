import { expect, it } from "vitest";
import { runCandidate, type Candidate } from "./operations-synthesis";

const base: Candidate = {
  decider: "caller", signal: [0,0,1,1], policy: [1,2], receipt: "status", goal: "match",
};

it("both projections publish, only the caller-directed transcript contains the choice", async () => {
  for (const reviewer of [0,1,2,3]) {
    const route = reviewer < 2 ? 1 : 2;
    const reply = { published: true, tag: 0 };
    expect(await runCandidate(base, reviewer)).toEqual({
      route, reply, transcript: [reviewer >> 1, route, 1, 0],
    });
    expect(await runCandidate({ ...base, decider: "host" }, reviewer)).toEqual({
      route, reply, transcript: [1, 0],
    });
  }
});

it("replays parity routing for conflict avoidance, including a losing policy", async () => {
  const plan = { ...base, decider: "host", signal: [0,1,1,0], goal: "avoid", receipt: "parity", policy: [1,0] } as const;
  for (const reviewer of [0,1,2,3]) {
    const result = await runCandidate(plan, reviewer);
    expect(result.route).not.toBe(reviewer);
    expect(result.transcript).toEqual([1, plan.signal[reviewer]]);
  }
  expect((await runCandidate({ ...plan, policy: [0,1], receipt: "route" }, 1)).transcript).toEqual([0, 1]);
});

it("rejects incomplete policies before running any reviewer", async () => {
  await expect(runCandidate({ ...base, policy: [0] }, 0)).rejects.toThrow(RangeError);
});

it("enforces a common menu even for a caller ignoring its recommendation", async () => {
  const plan = { ...base, signal: [0,1,1,0], goal: "avoid", menus: [[1,2],[0,3]] } as const;
  for (const id of [0,1,2,3]) for (const route of [0,1,2,3]) {
    const result = runCandidate({...plan,policy:[route,route]}, id);
    if (plan.menus[plan.signal[id]].some(r => r === route))
      expect((await result).reply.published).toBe(true);
    else await expect(result).rejects.toMatchObject({cause:"denied",certainty:"not-started"});
  }
});

it("checks actual attempts independently of advice and keeps delegated choices private", async () => {
  const plan = { ...base, menus: [[0,1],[2,3]] };
  const dispatched: number[] = [];
  const options = { requireMenu: true, onPublish: (route: number) => dispatched.push(route) };
  expect((await runCandidate(plan, 0, { ...options, attempt: 0 })).transcript).toEqual([0,0,1,0]);
  const delegated = { ...plan, decider: "host" } as const;
  expect(await runCandidate(delegated, 0, { ...options, attempt: 3 })).toEqual({
    route: 1, reply: { published: true, tag: 0 }, transcript: [1,0],
  });
  for (const candidate of [plan, delegated]) {
    await expect(runCandidate({ ...candidate, policy: [3,2] }, 0, options))
      .rejects.toMatchObject({ cause: "denied", certainty: "not-started" });
  }
  await expect(runCandidate(plan, 0, { ...options, attempt: 2 }))
    .rejects.toMatchObject({ cause: "denied", certainty: "not-started" });
  await expect(runCandidate(base, 0, options)).rejects.toThrow(RangeError);
  await expect(runCandidate({ ...plan, menus: [[1],[4]] }, 0, options)).rejects.toThrow(RangeError);
  expect(dispatched).toEqual([0,1]);
});

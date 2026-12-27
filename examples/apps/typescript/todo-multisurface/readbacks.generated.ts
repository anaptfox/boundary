// Generated from declared contracts and call order. Review inputs and assertions.
import { readbackTest, sampledReadback, type FixtureSubject } from "@foxworth/boundary/devtools";
import type { current as fixture } from "./fixture";
type Subject = FixtureSubject<typeof fixture.cases>;

export const readbacks = {
  "agent.complete.screen.list": sampledReadback("agent.complete.screen.list", async (app: Subject, matches) => {
    const rows = await app.screen.direct.list(...app.screen.contextArgs);
    const target = matches ? rows.find(row => matches(row)) : rows[1] ?? rows[0];
    if (!target && !matches) throw new Error("Readback needs a seeded row");
    return target;
  }, async (app, target) => {
    const input = { id: target.id };
    const reply = await app.agent.direct.complete(input, ...app.agent.contextArgs);
    const rows = await app.screen.direct.list(...app.screen.contextArgs);
    const seen = rows.find(row => row.id === reply.id);
    return { input, reply, seen };
  }, {
    completed: ({ reply, seen }) => seen?.completed === reply.completed,
    id: ({ reply, seen }) => seen?.id === reply.id,
    title: ({ reply, seen }) => seen?.title === reply.title,
  }),
  "screen.clear.agent.list": readbackTest("screen.clear.agent.list", async (app: Subject) => {
    const reply = await app.screen.direct.clear(...app.screen.contextArgs);
    const seen = await app.agent.direct.list(...app.agent.contextArgs);
    return { reply, seen };
  }), // Supply an expectation. No comparable fields.
  "screen.complete.agent.list": sampledReadback("screen.complete.agent.list", async (app: Subject, matches) => {
    const rows = await app.agent.direct.list(...app.agent.contextArgs);
    const target = matches ? rows.find(row => matches(row)) : rows[1] ?? rows[0];
    if (!target && !matches) throw new Error("Readback needs a seeded row");
    return target;
  }, async (app, target) => {
    const input = { id: target.id };
    const reply = await app.screen.direct.complete(input, ...app.screen.contextArgs);
    const rows = await app.agent.direct.list(...app.agent.contextArgs);
    const seen = rows.find(row => row.id === reply.id);
    return { input, reply, seen };
  }, {
    completed: ({ reply, seen }) => seen?.completed === reply.completed,
    id: ({ reply, seen }) => seen?.id === reply.id,
    title: ({ reply, seen }) => seen?.title === reply.title,
  }),
  "screen.reopen.agent.list": sampledReadback("screen.reopen.agent.list", async (app: Subject, matches) => {
    const rows = await app.agent.direct.list(...app.agent.contextArgs);
    const target = matches ? rows.find(row => matches(row)) : rows[1] ?? rows[0];
    if (!target && !matches) throw new Error("Readback needs a seeded row");
    return target;
  }, async (app, target) => {
    const input = { id: target.id };
    const reply = await app.screen.direct.reopen(input, ...app.screen.contextArgs);
    const rows = await app.agent.direct.list(...app.agent.contextArgs);
    const seen = rows.find(row => row.id === reply.id);
    return { input, reply, seen };
  }, {
    completed: ({ reply, seen }) => seen?.completed === reply.completed,
    id: ({ reply, seen }) => seen?.id === reply.id,
    title: ({ reply, seen }) => seen?.title === reply.title,
  }),
} as const;

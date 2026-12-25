import { expect, it } from "vitest";
import { createTwoPhaseAcceptance } from "@foxworth/boundary/harness";

it("enforces owner-only two-phase acceptance (preview -> single-use apply)", async () => {
  let now = 1_000_000;
  const applied: string[] = [];
  const acceptance = createTwoPhaseAcceptance<
    { role: "owner" | "agent" },
    { candidateId: string },
    { candidateId: string; diffCount: number },
    { baseline: string }
  >({
    isOwner: (ctx) => ctx.role === "owner",
    preview: (input) => ({ candidateId: input.candidateId, diffCount: 2 }),
    apply: (input) => {
      applied.push(input.candidateId);
      return { baseline: input.candidateId };
    },
    ttlMs: 5_000,
    clock: () => now,
  });

  const agentPreview = await acceptance.preview({ candidateId: "cand-1" }, { role: "agent" });
  expect(agentPreview.ok).toBe(false);

  const ownerPreview = await acceptance.preview({ candidateId: "cand-1" }, { role: "owner" });
  expect(ownerPreview.ok).toBe(true);
  if (!ownerPreview.ok) throw new Error("expected owner preview");
  expect(ownerPreview.delivery).toBe("awaiting_confirmation");

  // Agent cannot apply even if it steals the previewToken.
  const agentApply = await acceptance.apply(
    { previewToken: ownerPreview.value.previewToken, confirm: true },
    { role: "agent" },
  );
  expect(agentApply.ok).toBe(false);
  expect(applied).toEqual([]);

  // Owner applies once -> committed; replay is rejected.
  const ownerApply = await acceptance.apply(
    { previewToken: ownerPreview.value.previewToken, confirm: true },
    { role: "owner" },
  );
  expect(ownerApply.ok).toBe(true);
  expect(ownerApply.delivery).toBe("committed");
  expect(applied).toEqual(["cand-1"]);

  const replay = await acceptance.apply(
    { previewToken: ownerPreview.value.previewToken, confirm: true },
    { role: "owner" },
  );
  expect(replay.ok).toBe(false);
  if (!replay.ok) expect(replay.error.code).toBe("PREVIEW_NOT_FOUND");

  // Expired preview token is rejected.
  const p2 = await acceptance.preview({ candidateId: "cand-2" }, { role: "owner" });
  if (!p2.ok) throw new Error("expected preview");
  now += 10_000;
  const expired = await acceptance.apply(
    { previewToken: p2.value.previewToken, confirm: true },
    { role: "owner" },
  );
  expect(expired.ok).toBe(false);
  if (!expired.ok) expect(expired.error.code).toBe("PREVIEW_EXPIRED");
});

it("detaches reviewed state, denies MCP and consumes the token before dispatch", async () => {
  const effects: string[] = [];
  const gate = createTwoPhaseAcceptance({
    isOwner: (actor: "desktop" | "mcp") => actor === "desktop",
    preview: (input: { name: string }) => ({ name: input.name }),
    async apply(input, preview) {
      effects.push(input.name, preview.name);
      throw new Error("sensitive details");
    },
  });
  const input = { name: "reviewed" };
  const result = await gate.preview(input, "desktop");
  if (!result.ok) throw new Error("expected preview");
  input.name = "modified";
  result.value.preview.name = "modified";
  const request = { previewToken: result.value.previewToken, confirm: true as const };
  expect(await gate.apply(request, "mcp")).toMatchObject({ error: { code: "OWNER_REQUIRED" } });
  // Runtime callers can omit the required field even though TypeScript rejects it.
  // @ts-expect-error confirmation must be explicitly true
  expect(await gate.apply({ ...request, confirm: false }, "desktop")).toMatchObject({
    error: { code: "CONFIRMATION_REQUIRED" },
  });
  const replies = await Promise.all([gate.apply(request, "desktop"), gate.apply(request, "desktop")]);
  expect(effects).toEqual(["reviewed", "reviewed"]);
  expect(replies).toContainEqual(expect.objectContaining({ delivery: "unknown" }));
  expect(replies).toContainEqual(expect.objectContaining({ delivery: "not_started" }));
  expect(JSON.stringify(replies)).not.toContain("sensitive details");
});

it("expires at the exact deadline and rejects invalid lifetimes", async () => {
  let now = 10;
  const options = {
    isOwner: () => true, clock: () => now, ttlMs: 1,
    preview: () => null, apply: () => "done",
  };
  expect(() => createTwoPhaseAcceptance({ ...options, ttlMs: NaN })).toThrow(RangeError);
  const gate = createTwoPhaseAcceptance(options);
  const result = await gate.preview({}, {});
  if (!result.ok) throw new Error("expected preview");
  now++;
  expect(await gate.apply({ previewToken: result.value.previewToken, confirm: true }, {}))
    .toMatchObject({ error: { code: "PREVIEW_EXPIRED" } });
});

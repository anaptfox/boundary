// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  bindProjection,
  compileInteractions,
  defineInteraction,
  direct,
  directRealizationIds,
  implementInteractions,
  installInteractions,
  projectInteractions,
  type SeamFact,
} from "@foxworth/boundary";
import {
  DEFAULT_HANDOFF_LIMITS,
  HandoffError,
  guardRawWireBytes,
  guardUntrustedPayload,
} from "@foxworth/boundary/handoff";
import { portableSchema } from "@foxworth/boundary/program";
import { measure, measureSync, recordCase } from "./measure";

const Echo = portableSchema<Readonly<{ text: string }>>({
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
});

function buildNestedObject(depth: number): Record<string, unknown> {
  let current: Record<string, unknown> = {};
  for (let index = 1; index < depth; index += 1) {
    current = { n: current };
  }
  return current;
}

describe("seam telemetry and handoff bounds benchmarks", () => {
  it("records tap-off, tap-sync, and handoff bounds-bomb timings", async () => {
    const definitions = {
      echo: defineInteraction({
        id: "bench.seam.echo",
        input: Echo,
        output: Echo,
        reads: ["bench"],
        changes: [],
      }),
    } as const;
    const compiled = compileInteractions(definitions);
    const implementations = implementInteractions(definitions, {
      echo: (input) => input,
    });
    const { installation } = installInteractions(compiled, {
      installationId: "installation:bench-seam:1",
      implementations,
      realizationIds: directRealizationIds(compiled, "v1"),
    });
    const projection = projectInteractions(compiled, {
      echo: direct(compiled.handles.echo),
    });

    const tapOffResult = bindProjection(projection, installation, {
      admit: () => ({ decision: "allow" }),
    });
    if (tapOffResult.status !== "bound") throw new Error("tap-off bench binding failed");
    const tapOffCaller = tapOffResult.binding.connect();

    let tappedCount = 0;
    let lastFactKind: SeamFact["kind"] | undefined;
    const tapSyncResult = bindProjection(projection, installation, {
      admit: () => ({ decision: "allow" }),
      tap: (fact) => {
        tappedCount += 1;
        lastFactKind = fact.kind;
      },
      tapTiming: "total",
      trustTier: "internal",
      callerName: "bench",
    });
    if (tapSyncResult.status !== "bound") throw new Error("tap-sync bench binding failed");
    const tapSyncCaller = tapSyncResult.binding.connect();

    const input = Object.freeze({ text: "x" });

    expect(await tapOffCaller.call(projection.handles.echo, input)).toEqual(input);
    recordCase({
      id: "ts.dispatch.binding.tap-off",
      lang: "ts",
      class: "per-call",
      ...(await measure(() => tapOffCaller.call(projection.handles.echo, input), {
        warmup: 50,
        iters: 400,
      })),
    });

    expect(await tapSyncCaller.call(projection.handles.echo, input)).toEqual(input);
    const beforeTapBench = tappedCount;
    recordCase({
      id: "ts.dispatch.binding.tap-sync",
      lang: "ts",
      class: "per-call",
      ...(await measure(() => tapSyncCaller.call(projection.handles.echo, input), {
        warmup: 50,
        iters: 400,
      })),
    });
    expect(tappedCount - beforeTapBench).toBe(450);
    expect(lastFactKind).toBe("invoked");

    const twoMbWireBomb = `{"text":"${"x".repeat(2 * 1024 * 1024)}"}`;
    const depth5000Bomb = buildNestedObject(5_000);

    const rejectBombs = (): void => {
      let wireCode: string | undefined;
      try {
        guardRawWireBytes(twoMbWireBomb, DEFAULT_HANDOFF_LIMITS, "payload");
      } catch (error) {
        if (error instanceof HandoffError) wireCode = error.code;
      }
      if (wireCode !== "PAYLOAD_TOO_LARGE") {
        throw new Error(`expected PAYLOAD_TOO_LARGE, got ${String(wireCode)}`);
      }

      let depthCode: string | undefined;
      try {
        guardUntrustedPayload(depth5000Bomb, DEFAULT_HANDOFF_LIMITS, "payload");
      } catch (error) {
        if (error instanceof HandoffError) depthCode = error.code;
      }
      if (depthCode !== "PAYLOAD_TOO_DEEP") {
        throw new Error(`expected PAYLOAD_TOO_DEEP, got ${String(depthCode)}`);
      }
    };

    rejectBombs();
    recordCase({
      id: "ts.handoff.bounds-bomb",
      lang: "ts",
      class: "per-call",
      ...measureSync(rejectBombs, { warmup: 10, iters: 100 }),
    });
  });
});

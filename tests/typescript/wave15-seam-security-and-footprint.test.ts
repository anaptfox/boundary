import { describe, expect, it } from "vitest";
import {
  b,
  createHost,
  declaredInteractionError,
  defineInteraction,
  type SeamFact,
} from "@foxworth/boundary";
import { guardUntrustedPayload, DEFAULT_HANDOFF_LIMITS } from "@foxworth/boundary/handoff";
import { normalizeJson } from "@foxworth/boundary/program";
import { createFootprintTracker, verifyFootprint } from "@foxworth/boundary/testing";

const SECRET = "CANARY_SECRET_XYZ_987";

describe("Wave 1.5 integrated seam security, differential bounds, and footprint verification", () => {
  it("never leaks caller secrets from input, output, context, errors, denials, or extra keys into SeamTap", async () => {
    const tooSmall = b.object({ detail: b.string() });
    const definitions = {
      echo: defineInteraction({
        id: "sec.echo",
        input: b.object({
          id: b.string({ minLength: 1 }),
          meta: b.optional(b.record(b.string())),
        }),
        output: b.object({ echoed: b.string() }),
        errors: { tooSmall },
        reads: ["document:{input.id}"],
        changes: ["document:{input.id}"],
      }),
    } as const;

    const facts: SeamFact[] = [];
    const seenArgCounts: number[] = [];
    const host = createHost(definitions, {
      installationId: "sec:local:1",
      realizationVersion: "1",
      tap: (...args: unknown[]) => {
        seenArgCounts.push(args.length);
        facts.push(args[0] as SeamFact);
      },
      trustTier: "untrusted-external",
      handlers: {
        echo: (input, _ctx: { allow: boolean; secretToken: string }) => {
          if (input.id === "err") {
            throw declaredInteractionError(definitions.echo, "tooSmall", { detail: SECRET });
          }
          if (input.id === "boom") {
            throw new Error(`internal failure: ${SECRET}`);
          }
          return { echoed: SECRET };
        },
      },
      callers: {
        client: {
          direct: ["echo"],
          admit: (ctx: { allow: boolean; secretToken: string }) => ctx.allow,
        },
      },
    });

    const ctxAllow = { allow: true, secretToken: SECRET };
    const ctxDeny = { allow: false, secretToken: SECRET };

    // 1. Returned with secret in output & input & context
    await host.tryCallers.client.echo({ id: SECRET }, ctxAllow);
    // 2. Declared error with secret in details
    await host.tryCallers.client.echo({ id: "err" }, ctxAllow);
    // 3. Realization fault with secret in thrown Error.message
    await host.tryCallers.client.echo({ id: "boom" }, ctxAllow);
    // 4. Denied with secret in reason & context
    await host.tryCallers.client.echo({ id: "ok" }, ctxDeny);
    // 5. Invalid input with secret in additionalProperties key
    await host.tryCallers.client.echo({ id: "ok", [SECRET]: "bad" } as never, ctxAllow);
    // 6. Invalid input with secret in b.record dynamic key
    await host.tryCallers.client.echo({ id: "ok", meta: { [SECRET]: 123 as never } } as never, ctxAllow);

    expect(facts.length).toBe(6);
    // SeamTap MUST receive only (fact) — never live context!
    expect(seenArgCounts.every((count) => count === 1)).toBe(true);

    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain(SECRET);
    expect(facts.every((fact) => fact.kind === "invoked" && fact.header.trustTier === "untrusted-external")).toBe(true);
  });

  it("guardUntrustedPayload matches normalizeJson rejection parity and preserves __proto__ as data", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;

    const sparse: unknown[] = [];
    sparse[2] = "x";

    const hostileGetter = {};
    let getterCalled = false;
    Object.defineProperty(hostileGetter, "a", {
      enumerable: true,
      get() {
        getterCalled = true;
        return "boom";
      },
    });

    class CustomBox {
      x = 1;
    }

    const rejectedCases: unknown[] = [
      cycle,
      sparse,
      Symbol("s"),
      () => {},
      Number.NaN,
      Number.POSITIVE_INFINITY,
      hostileGetter,
      new CustomBox(),
    ];

    for (const candidate of rejectedCases) {
      let guardThrew = false;
      try {
        guardUntrustedPayload(candidate, DEFAULT_HANDOFF_LIMITS);
      } catch {
        guardThrew = true;
      }
      let normThrew = false;
      try {
        normalizeJson(candidate);
      } catch {
        normThrew = true;
      }
      expect(guardThrew).toBe(true);
      expect(normThrew).toBe(true);
    }
    expect(getterCalled).toBe(false);

    const protoObj = JSON.parse('{"__proto__":{"safe":true}}') as Record<string, unknown>;
    expect(() => guardUntrustedPayload(protoObj, DEFAULT_HANDOFF_LIMITS)).not.toThrow();
    const normalized = normalizeJson(protoObj) as Record<string, unknown>;
    expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
  });

  it("verifyFootprint distinguishes exact, over-declared, undeclared read/write, and dynamic IDOR violations", () => {
    const contract = {
      id: "document.edit",
      reads: ["document:{input.id}"],
      changes: ["document:{input.id}", "suggestions"],
    };

    const exactTracker = createFootprintTracker();
    exactTracker.read("document:doc-1");
    exactTracker.write("document:doc-1");
    exactTracker.write("suggestions");
    const exact = verifyFootprint(contract, { id: "doc-1" }, exactTracker.snapshot());
    expect(exact.status).toBe("exact");
    expect(exact.sound).toBe(true);

    const overDeclared = verifyFootprint(
      contract,
      { id: "doc-1" },
      { reads: ["document:doc-1"], writes: ["document:doc-1"] },
    );
    expect(overDeclared.status).toBe("over-declared");
    expect(overDeclared.sound).toBe(true);
    expect(overDeclared.overDeclaredWrites).toEqual(["suggestions"]);

    const idor = verifyFootprint(
      contract,
      { id: "doc-1" },
      { reads: ["document:doc-1", "secrets:key"], writes: ["document:doc-2", "suggestions"] },
    );
    expect(idor.status).toBe("violation");
    expect(idor.sound).toBe(false);
    expect(idor.undeclaredReads).toEqual(["secrets:key"]);
    expect(idor.undeclaredWrites).toEqual(["document:doc-2"]);
    expect(idor.overDeclaredWrites).toEqual(["document:doc-1"]);

    // Fail-closed: missing placeholder throws instead of silently widening!
    expect(() => verifyFootprint(contract, {}, { reads: [], writes: ["document:doc-2"] })).toThrow(
      /UNRESOLVED_FOOTPRINT_PLACEHOLDER|unresolved/i,
    );
  });
});

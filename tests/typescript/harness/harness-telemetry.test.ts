import { b, createHost, defineInteraction } from "@foxworth/boundary";
import { isBoundaryDebtReport } from "@foxworth/boundary/telemetry";
import { describe, expect, it } from "vitest";
import { createDiscoveryCatalog } from "../../../packages/harness/core/index";
import {
  createHarnessTelemetry,
  discoveryCatalogToSurfaceOffers,
  type HarnessTelemetry,
} from "../../../packages/harness/telemetry/index";

const read = (id: string) =>
  defineInteraction({
    id,
    output: b.object({ ok: b.boolean() }),
    reads: ["daemon"],
    changes: [],
  });

function fixture(telemetry: HarnessTelemetry, trustTier?: string) {
  const host = createHost(
    { status: read("app.status"), unused: read("app.unused"), accept: read("app.accept") },
    {
      installationId: "installation:harness:telemetry",
      realizationVersion: "1",
      tap: telemetry.tap,
      ...(trustTier === undefined ? {} : { trustTier }),
      handlers: {
        status: () => ({ ok: true }),
        unused: () => ({ ok: true }),
        accept: () => ({ ok: true }),
      },
      callers: { main: { direct: ["status", "unused", "accept"], admit: () => true } },
    },
  );
  const catalog = createDiscoveryCatalog(host.bindings.main, { ownerOnly: ["app.accept"] });
  return { host, catalog };
}

const overbroad = (report: ReturnType<HarnessTelemetry["analyzeDebt"]>) =>
  report.findings.filter((finding) => finding.kind === "overbroad-projection");

describe("harness telemetry", () => {
  it.each([undefined, "trusted-local"])(
    "reports only unused agent-facing operations (trust tier %s)",
    async (trustTier) => {
      const telemetry = createHarnessTelemetry();
      const { host, catalog } = fixture(telemetry, trustTier);

      await host.callers.main.status();
      await host.callers.main.status();
      expect(telemetry.drain().facts).toHaveLength(2);

      const report = telemetry.analyzeDebt(catalog);
      expect(isBoundaryDebtReport(report)).toBe(true);
      expect(report.completeness).toMatchObject({ complete: true, observed: 2 });
      expect(overbroad(report)).toEqual([
        expect.objectContaining({
          trustTier: trustTier ?? "unspecified",
          projectionDigest: host.bindings.main.manifest.projectionDigest,
          offeredCount: 2,
          observedCount: 1,
          narrowingCandidates: ["app.unused"],
        }),
      ]);
    },
  );

  it("does not retain offers between analyses", async () => {
    const telemetry = createHarnessTelemetry();
    const { host, catalog } = fixture(telemetry);
    await host.callers.main.status();

    const narrowed = catalog.narrow({ interactions: ["app.status"] });
    expect(overbroad(telemetry.analyzeDebt(catalog))).toHaveLength(1);
    expect(overbroad(telemetry.analyzeDebt(narrowed))).toEqual([]);
    expect(overbroad(telemetry.analyzeDebt([]))).toEqual([]);
    expect(telemetry.snapshot().tiers.flatMap((tier) => tier.offers)).toEqual([]);
  });

  it("accepts prebuilt offers keyed by projection digest", async () => {
    const telemetry = createHarnessTelemetry();
    const { host, catalog } = fixture(telemetry);
    await host.callers.main.status();

    const offers = discoveryCatalogToSurfaceOffers(
      catalog,
      host.bindings.main.manifest.projectionDigest,
    );
    expect(overbroad(telemetry.analyzeDebt(offers))).toEqual([
      expect.objectContaining({ narrowingCandidates: ["app.unused"] }),
    ]);
  });

  it("withholds narrowing candidates when the ring drops facts", async () => {
    const telemetry = createHarnessTelemetry({ capacity: 1 });
    const { host, catalog } = fixture(telemetry);
    await host.callers.main.status();
    await host.callers.main.unused();

    const report = telemetry.analyzeDebt(catalog);
    expect(isBoundaryDebtReport(report)).toBe(true);
    expect(report.completeness).toMatchObject({ complete: false, dropped: 1 });
    expect(overbroad(report)).toEqual([
      expect.objectContaining({ disposition: "indeterminate-under-lag" }),
    ]);
  });
});

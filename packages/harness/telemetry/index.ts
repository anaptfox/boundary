import {
  analyzeBoundaryDebt,
  createRingBufferTap,
  createTelemetryAggregator,
  type BoundaryDebtReport,
  type DebtAnalysisOptions,
  type RingBufferTap,
  type RingDrainBatch,
  type RingDropPolicy,
  type SurfaceOffer,
  type TelemetryAggregator,
  type TelemetryCaps,
  type TelemetrySnapshot,
} from "@foxworth/boundary/telemetry";
import type { DiscoveryCatalog } from "../core/discovery";

/** Bound on remembered binding/tier/caller combinations. */
const MAX_OBSERVED_SURFACES = 256;

type ObservedSurface = Readonly<{
  bindingDigest: string;
  projectionDigest: string;
  trustTier?: string;
  callerName?: string;
}>;

export type HarnessTelemetryOptions = Readonly<{
  capacity?: number;
  dropPolicy?: RingDropPolicy;
  caps?: Partial<TelemetryCaps>;
  retryThrashThreshold?: number;
}>;

export type HarnessTelemetry = Readonly<{
  /** Pass as `tap` to `bindProjection`, `createHost`, or `createModuleHost`. */
  tap: RingBufferTap["tap"];
  ring: RingBufferTap;
  aggregator: TelemetryAggregator;
  drain(): RingDrainBatch;
  snapshot(): TelemetrySnapshot;
  /**
   * Catalog offers are matched to the facts observed for its `bindingDigest`.
   * Offers apply to this report only and are not registered on `aggregator`.
   */
  analyzeDebt(
    catalogOrOffers: DiscoveryCatalog | readonly SurfaceOffer[],
    options?: DebtAnalysisOptions,
  ): BoundaryDebtReport;
}>;

/**
 * Describe a catalog's non-`ownerOnly` operations as an offered surface.
 *
 * Telemetry joins offers to invocations by projection digest, which a catalog
 * does not carry. Pass `binding.manifest.projectionDigest` as `surfaceId` when
 * registering these offers yourself; the default (`catalog.bindingDigest`)
 * matches no invocation facts. `HarnessTelemetry.analyzeDebt` resolves it for you.
 */
export function discoveryCatalogToSurfaceOffers(
  catalog: DiscoveryCatalog,
  surfaceId: string = catalog.bindingDigest,
): readonly SurfaceOffer[] {
  const interactions = catalog.listAll().map(({ alias, interactionId, modes }) =>
    Object.freeze({ alias, interactionId, modes }),
  );
  if (interactions.length === 0) return Object.freeze([]);
  // Offer registration reads only the projection digest and these interaction
  // fields; a catalog cannot supply the rest of a ProjectionManifest.
  const manifest = Object.freeze({
    version: 1,
    projectionDigest: surfaceId,
    interactions: Object.freeze(interactions),
  }) as unknown as SurfaceOffer["manifest"];
  return Object.freeze([Object.freeze({ manifest })]);
}

/** Overlay offers on a snapshot without mutating the long-lived aggregator. */
function withOffers(
  snapshot: TelemetrySnapshot,
  offers: readonly SurfaceOffer[],
): TelemetrySnapshot {
  const offered = createTelemetryAggregator({ caps: snapshot.caps });
  for (const offer of offers) offered.registerOffer(offer);

  const tiers = new Map(snapshot.tiers.map((tier) => [tier.trustTier, tier]));
  for (const incoming of offered.snapshot().tiers) {
    const tier = tiers.get(incoming.trustTier);
    if (!tier) {
      tiers.set(incoming.trustTier, incoming);
      continue;
    }
    const merged = new Map(
      [...tier.offers, ...incoming.offers].map((offer) => [offer.projectionDigest, offer]),
    );
    tiers.set(incoming.trustTier, { ...tier, offers: [...merged.values()] });
  }
  return {
    ...snapshot,
    tiers: [...tiers.values()].sort((a, b) => (a.trustTier < b.trustTier ? -1 : 1)),
  };
}

export function createHarnessTelemetry(options: HarnessTelemetryOptions = {}): HarnessTelemetry {
  const ring = createRingBufferTap({
    ...(options.capacity === undefined ? {} : { capacity: options.capacity }),
    ...(options.dropPolicy === undefined ? {} : { dropPolicy: options.dropPolicy }),
  });
  const aggregator = createTelemetryAggregator({
    ...(options.caps === undefined ? {} : { caps: options.caps }),
    ...(options.retryThrashThreshold === undefined
      ? {}
      : { retryThrashThreshold: options.retryThrashThreshold }),
  });
  const surfaces = new Map<string, ObservedSurface>();
  let surfacesOverflowed = false;

  function drain(): RingDrainBatch {
    const batch = ring.drain();
    aggregator.ingestBatch(batch);
    for (const fact of batch.facts) {
      const source = fact.kind === "invoked" ? fact.header : fact;
      const { bindingDigest, projectionDigest, trustTier, callerName } = source;
      const key = JSON.stringify([bindingDigest, trustTier, callerName]);
      if (surfaces.has(key)) continue;
      if (surfaces.size >= MAX_OBSERVED_SURFACES) {
        surfacesOverflowed = true;
        continue;
      }
      surfaces.set(key, { bindingDigest, projectionDigest, trustTier, callerName });
    }
    return batch;
  }

  function catalogOffers(catalog: DiscoveryCatalog): readonly SurfaceOffer[] {
    const observed = [...surfaces.values()].filter(
      (surface) => surface.bindingDigest === catalog.bindingDigest,
    );
    // A forgotten surface is indistinguishable from an unused one, so withhold
    // the offer rather than report used operations as narrowing candidates.
    if (observed.length === 0) {
      return surfacesOverflowed ? [] : discoveryCatalogToSurfaceOffers(catalog);
    }
    return observed.flatMap(({ projectionDigest, trustTier, callerName }) =>
      discoveryCatalogToSurfaceOffers(catalog, projectionDigest).map((offer) => ({
        ...offer,
        ...(trustTier === undefined ? {} : { trustTier }),
        ...(callerName === undefined ? {} : { callerName }),
      })),
    );
  }

  return Object.freeze({
    tap: ring.tap,
    ring,
    aggregator,
    drain,
    snapshot() {
      drain();
      return aggregator.snapshot();
    },
    analyzeDebt(catalogOrOffers, analysisOptions) {
      drain();
      const offers =
        "listAll" in catalogOrOffers ? catalogOffers(catalogOrOffers) : catalogOrOffers;
      return analyzeBoundaryDebt(withOffers(aggregator.snapshot(), offers), analysisOptions);
    },
  });
}

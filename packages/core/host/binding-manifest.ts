import {
  createCatalog, digestProgram, hashJson,
  type CatalogEntry, type InteractionDescriptor, type JsonObject, type JsonValue, type Program,
} from "@foxworth/boundary/program";
import { compareUtf8, snapshotForHash } from "#program/internal";
import type { ModeEntry } from "./binding-state";
import type {
  InteractionInstallation, Projection, ProjectionBindingInteraction,
  ProjectionBindingManifest, ProjectionSelections,
} from "./types";

export const PROJECTION_BINDING_DOMAIN = "boundary.projection-binding/v1";

function selectedProgram(descriptors: InteractionDescriptor[]): Program {
  const interactions = Object.freeze(descriptors.sort((a, b) => compareUtf8(a.contract.id, b.contract.id)));
  return Object.freeze({ version: 1, interactions, programDigest: digestProgram(interactions) });
}

// Only compiled, immutable programs reach this path. Keep their canonical
// snapshots out of the public manifest, sharing already-owned schema nodes.
const snapshots = new WeakMap<Program, JsonValue>();
function programSnapshot(program: Program): JsonValue {
  let snapshot = snapshots.get(program);
  if (snapshot === undefined) {
    snapshot = snapshotForHash(program);
    snapshots.set(program, snapshot);
  }
  return snapshot;
}

// Exact instance identity is intentional. Never retain admission, revocation,
// caller metadata or a parent binding in an entry.
const manifests = new WeakMap<object, WeakMap<object, ProjectionBindingManifest>>();

export function prepareBindingManifest<Selections extends ProjectionSelections, Context>(
  projection: Projection<Selections>,
  installation: InteractionInstallation<Context>,
  modeEntries: readonly ModeEntry<Context>[],
  root: boolean,
): ProjectionBindingManifest {
  const previous = root ? manifests.get(projection) : undefined;
  const cached = previous?.get(installation);
  if (cached) return cached;

  const actualDescriptors = [
    ...new Map(
      modeEntries.map((entry) => [
        entry.actual.descriptor.contract.id,
        entry.actual.descriptor,
      ]),
    ).values(),
  ];
  // Every entry comes from this installation, including inherited restrictions.
  // The descriptors have already passed createProgram at compilation.
  const installed = installation.manifest.program;
  const actualProgram = actualDescriptors.length === installed.interactions.length
    ? installed
    : selectedProgram(actualDescriptors);
  const actualAvailability: CatalogEntry[] = [];
  for (const descriptor of actualProgram.interactions) {
    const entries = modeEntries.filter(
      (entry) => entry.actual.contract.id === descriptor.contract.id,
    );
    const direct = entries.find((entry) => entry.mode === "direct");
    const request = entries.find((entry) => entry.mode === "request");
    actualAvailability.push({
      interactionId: descriptor.contract.id,
      ...(direct === undefined
        ? {}
        : { direct: { realizationId: direct.realizationId } }),
      ...(request === undefined
        ? {}
        : {
            request: {
              realizationId: request.realizationId,
              controlDigest: request.actual.request!.controlDigest,
              previewSchema: request.actual.request!.previewSchema,
            },
          }),
    });
  }
  const actualCatalog = createCatalog(actualProgram, actualAvailability);
  const manifestInteractions: ProjectionBindingInteraction[] = modeEntries
    .map((entry) =>
      Object.freeze({
        alias: entry.alias,
        interactionId: entry.actual.contract.id,
        expectedContractDigest: entry.expected.contractDigest,
        actualContractDigest: entry.actual.descriptor.contractDigest,
        inputArity: entry.actual.inputArity,
        mode: entry.mode,
        realizationId: entry.realizationId,
        ...(entry.mode === "request"
          ? {
              request: Object.freeze({
                controlDigest: entry.actual.request!.controlDigest,
                previewSchema: entry.actual.request!.previewSchema,
              }),
            }
          : {}),
      }),
    )
    .sort((left, right) => {
      const alias = compareUtf8(left.alias, right.alias);
      return alias === 0 ? compareUtf8(left.mode, right.mode) : alias;
    });
  const identity = Object.freeze({
    version: 1,
    projectionDigest: projection.projectionDigest,
    installationId: installation.installationId,
    installationDigest: installation.manifest.installationDigest,
    expectedProgramDigest: projection.program.programDigest,
    actualProgramDigest: actualProgram.programDigest,
    expectedProgram: projection.program,
    actualProgram,
    actualCatalog,
    interactions: Object.freeze(manifestInteractions),
  });
  const bindingDigest = hashJson(
    PROJECTION_BINDING_DOMAIN,
    {
      ...identity,
      expectedProgram: programSnapshot(identity.expectedProgram),
      actualProgram: programSnapshot(identity.actualProgram),
    } as unknown as JsonObject,
  );
  const manifest: ProjectionBindingManifest = Object.freeze({
    ...identity,
    version: 1,
    bindingDigest,
  });

  if (root) {
    const row = previous ?? new WeakMap<object, ProjectionBindingManifest>();
    row.set(installation, manifest);
    if (!previous) manifests.set(projection, row);
  }
  return manifest;
}

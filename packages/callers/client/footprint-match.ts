import { footprintSubsumes, resolveFootprints, type JsonValue } from "@foxworth/boundary/program";

export function footprintResourcesIntersect(
  reads: readonly string[],
  changes: readonly string[],
): boolean {
  return reads.some((read) =>
    changes.some((change) =>
      read === change || footprintSubsumes(read, change) || footprintSubsumes(change, read),
    ),
  );
}

export function effectiveReadResources(
  templates: readonly string[],
  input: JsonValue | undefined,
): readonly string[] {
  if (input === undefined || !templates.some((value) => value.includes("{"))) {
    return templates;
  }
  return resolveFootprints(templates, input);
}

export function effectiveChangeResources(
  changes: readonly string[],
  scopedChanges: readonly string[] | undefined,
): readonly string[] {
  if (scopedChanges === undefined) return changes;
  const plain = changes.filter((value) => !value.includes("{"));
  return plain.length === 0 ? scopedChanges : [...scopedChanges, ...plain];
}

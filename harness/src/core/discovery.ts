import {
  bindingDescriptions,
  hashJson,
  type InteractionMode,
  type JsonSchema,
  type JsonValue,
  type ProjectionBindingManifest,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import { createRequestId } from "./envelopes";

export type HarnessDiscoverySummary = Readonly<{
  name: string;
  interactionId: string;
  alias: string;
  modes: readonly InteractionMode[];
  summary: string;
  readOnly: boolean;
  core: boolean;
  ownerOnly: boolean;
  tags: readonly string[];
}>;

export type HarnessDiscoveryDetail = Readonly<
  HarnessDiscoverySummary & {
    /** Returned by remote discovery so readers can verify the snapshot. */
    bindingDigest?: Sha256Digest;
    description: string;
    reads: readonly string[];
    changes: readonly string[];
    inputArity: 0 | 1;
    inputSchema: JsonSchema;
    request?: Readonly<{ previewSchema: JsonSchema; controlDigest: Sha256Digest }>;
    outputSchema?: JsonSchema;
    errorSchema?: JsonSchema;
  }
>;

export type DiscoveryCatalogOptions = Readonly<{
  /** Interaction IDs or aliases exposed in the compact core agent surface. */
  core?: readonly string[];
  /** Interaction IDs or aliases structurally withheld from agent/MCP discovery. */
  ownerOnly?: readonly string[];
  /** Optional display/CLI name overrides keyed by interaction ID or alias. */
  names?: Readonly<Record<string, string>>;
  /** Optional search tags keyed by interaction ID or alias. */
  tags?: Readonly<Record<string, readonly string[]>>;
}>;

export type DiscoverySearchOptions = Readonly<{
  limit?: number;
  includeOwnerOnly?: boolean;
  readOnlyOnly?: boolean;
  tag?: string;
}>;

export type DiscoveryNarrowOptions = Readonly<{
  /** Canonical interaction IDs to keep. Omit to keep all interactions. */
  interactions?: readonly string[];
  /** Permitted interaction modes to intersect with each entry's modes. */
  modes?: readonly InteractionMode[];
  /** Whether to retain `ownerOnly` entries when narrowing (default `false`). */
  includeOwnerOnly?: boolean;
}>;

export type DiscoveryCatalog = Readonly<{
  readonly bindingDigest: Sha256Digest;
  readonly totalOperations: number;
  listCore(): readonly HarnessDiscoverySummary[];
  listAll(options?: Readonly<{ includeOwnerOnly?: boolean }>): readonly HarnessDiscoverySummary[];
  search(query: string, options?: DiscoverySearchOptions): readonly HarnessDiscoverySummary[];
  describe(
    nameOrId: string,
    options?: Readonly<{ includeOwnerOnly?: boolean }>,
  ): HarnessDiscoveryDetail | undefined;
  isOwnerOnly(nameOrId: string): boolean;
  narrow(options: DiscoveryNarrowOptions): DiscoveryCatalog;
}>;

function toManifest(
  source: ProjectionBindingManifest | Readonly<{ manifest: ProjectionBindingManifest }>,
): ProjectionBindingManifest {
  return "manifest" in source ? source.manifest : source;
}

function summarize(entry: HarnessDiscoveryDetail): HarnessDiscoverySummary {
  return Object.freeze({
    name: entry.name,
    interactionId: entry.interactionId,
    alias: entry.alias,
    modes: entry.modes,
    summary: entry.summary,
    readOnly: entry.readOnly,
    core: entry.core,
    ownerOnly: entry.ownerOnly,
    tags: entry.tags,
  });
}

function scoreMatch(entry: HarnessDiscoveryDetail, tokens: readonly string[]): number {
  if (tokens.length === 0) return entry.core ? 10 : 1;
  const nameLower = entry.name.toLowerCase();
  const idLower = entry.interactionId.toLowerCase();
  const aliasLower = entry.alias.toLowerCase();
  const summaryLower = entry.summary.toLowerCase();
  const descLower = entry.description.toLowerCase();
  const tagsLower = entry.tags.map((tag) => tag.toLowerCase());
  const footprintsLower = [...entry.reads, ...entry.changes].map((item) => item.toLowerCase());

  let score = 0;
  for (const token of tokens) {
    let tokenScore = 0;
    if (nameLower === token || idLower === token || aliasLower === token) tokenScore = 100;
    else if (nameLower.startsWith(token) || idLower.startsWith(token)) tokenScore = 60;
    else if (nameLower.includes(token) || idLower.includes(token) || aliasLower.includes(token)) {
      tokenScore = 40;
    } else if (tagsLower.some((tag) => tag === token || tag.includes(token))) tokenScore = 30;
    else if (summaryLower.includes(token)) tokenScore = 20;
    else if (footprintsLower.some((fp) => fp.includes(token))) tokenScore = 15;
    else if (descLower.includes(token)) tokenScore = 10;

    if (tokenScore === 0) return 0;
    score += tokenScore;
  }
  return score + (entry.core ? 5 : 0);
}

/**
 * Progressive agent/MCP discovery catalog derived directly from a Boundary
 * Binding or manifest. Keeps the default agent surface compact (`listCore`)
 * while providing `search` and on-demand full schema `describe`.
 */
export function createDiscoveryCatalog(
  source: ProjectionBindingManifest | Readonly<{ manifest: ProjectionBindingManifest }>,
  options: DiscoveryCatalogOptions = {},
): DiscoveryCatalog {
  const manifest = toManifest(source);
  const descriptions = bindingDescriptions(manifest);
  const coreSet = new Set(options.core ?? []);
  const ownerOnlySet = new Set(options.ownerOnly ?? []);
  const names = options.names ?? {};
  const tagsMap = options.tags ?? {};

  const grouped = new Map<
    string,
    { desc: (typeof descriptions)[number]; modes: InteractionMode[]; request?: HarnessDiscoveryDetail["request"] }
  >();
  for (const desc of descriptions) {
    const existing = grouped.get(desc.interactionId);
    if (existing) {
      if (desc.request) existing.request = desc.request;
      if (!existing.modes.includes(desc.mode)) existing.modes.push(desc.mode);
    } else {
      grouped.set(desc.interactionId, { desc, modes: [desc.mode], request: desc.request });
    }
  }

  const entries: HarnessDiscoveryDetail[] = [...grouped.values()].map(({ desc, modes, request }) => {
    const id = desc.interactionId;
    const alias = desc.alias;
    const name = names[id] ?? names[alias] ?? alias;
    const ownerOnly = ownerOnlySet.has(id) || ownerOnlySet.has(alias) || ownerOnlySet.has(name);
    const core = !ownerOnly && (coreSet.size === 0 || coreSet.has(id) || coreSet.has(alias) || coreSet.has(name));
    const tags = Object.freeze([...(tagsMap[id] ?? tagsMap[alias] ?? [])]);
    const contract = desc.expected.contract;
    const docs = desc.expected.docs;
    const inputSchema: JsonSchema =
      desc.inputArity === 0
        ? Object.freeze({ type: "object", properties: {}, additionalProperties: false })
        : contract.inputSchema;

    return Object.freeze({
      name,
      interactionId: id,
      alias,
      modes: Object.freeze([...modes]),
      summary: docs.summary ?? name,
      description: docs.description ?? docs.summary ?? "",
      readOnly: contract.changes.length === 0,
      reads: Object.freeze([...contract.reads]),
      changes: Object.freeze([...contract.changes]),
      core,
      ownerOnly,
      tags,
      inputArity: desc.inputArity,
      inputSchema,
      ...(request ? { request } : {}),
      ...(modes.includes("direct") ? { outputSchema: contract.outputSchema } : {}),
      ...(modes.includes("direct") && contract.errorSchema !== undefined
        ? { errorSchema: contract.errorSchema }
        : {}),
    });
  });

  return buildDiscoveryCatalog(manifest.bindingDigest, entries);
}

/** Internal builder shared by local manifest catalogs, `.narrow()`, and remote discovery. */
export function buildDiscoveryCatalog(
  bindingDigest: Sha256Digest,
  sourceEntries: readonly HarnessDiscoveryDetail[],
): DiscoveryCatalog {
  const entries = Object.freeze([...sourceEntries]);
  const byKey = new Map<string, HarnessDiscoveryDetail>();
  for (const entry of entries) {
    for (const key of [entry.name, entry.interactionId, entry.alias]) {
      if (!key.trim() || key.trim() !== key || (byKey.has(key) && byKey.get(key) !== entry)) {
        throw new TypeError(`Invalid or ambiguous discovery key: ${key}`);
      }
      byKey.set(key, entry);
    }
  }

  return Object.freeze({
    bindingDigest,
    totalOperations: entries.length,
    listCore() {
      return Object.freeze(entries.filter((entry) => entry.core && !entry.ownerOnly).map(summarize));
    },
    listAll(listOptions = {}) {
      const includeOwnerOnly = listOptions.includeOwnerOnly ?? false;
      return Object.freeze(
        entries
          .filter((entry) => includeOwnerOnly || !entry.ownerOnly)
          .map(summarize),
      );
    },
    search(query, searchOptions = {}) {
      const includeOwnerOnly = searchOptions.includeOwnerOnly ?? false;
      const readOnlyOnly = searchOptions.readOnlyOnly ?? false;
      const limit = Math.max(1, searchOptions.limit ?? 20);
      const tagFilter = searchOptions.tag?.trim().toLowerCase();
      const tokens = query
        .trim()
        .toLowerCase()
        .split(/[\s./:_-]+/u)
        .filter(Boolean);

      const scored: Array<{ entry: HarnessDiscoveryDetail; score: number }> = [];
      for (const entry of entries) {
        if (!includeOwnerOnly && entry.ownerOnly) continue;
        if (readOnlyOnly && !entry.readOnly) continue;
        if (tagFilter && !entry.tags.some((tag) => tag.toLowerCase() === tagFilter)) continue;
        const exact = [entry.name, entry.interactionId, entry.alias].includes(query.trim());
        const score = exact ? Number.MAX_SAFE_INTEGER : scoreMatch(entry, tokens);
        if (score > 0) scored.push({ entry, score });
      }
      scored.sort((left, right) => right.score - left.score || left.entry.name.localeCompare(right.entry.name));
      return Object.freeze(scored.slice(0, limit).map((item) => summarize(item.entry)));
    },
    describe(nameOrId, describeOptions = {}) {
      const entry = byKey.get(nameOrId);
      if (!entry) return undefined;
      if (entry.ownerOnly && !describeOptions.includeOwnerOnly) return undefined;
      return entry;
    },
    isOwnerOnly(nameOrId) {
      return byKey.get(nameOrId)?.ownerOnly ?? false;
    },
    narrow(narrowOptions) {
      const includeOwnerOnly = narrowOptions.includeOwnerOnly ?? false;
      const allowedInteractions =
        narrowOptions.interactions === undefined ? undefined : new Set(narrowOptions.interactions);
      const allowedModes =
        narrowOptions.modes === undefined ? undefined : new Set(narrowOptions.modes);

      const narrowedEntries: HarnessDiscoveryDetail[] = [];
      for (const entry of entries) {
        if (!includeOwnerOnly && entry.ownerOnly) continue;
        if (allowedInteractions !== undefined && !allowedInteractions.has(entry.interactionId)) {
          continue;
        }
        const modes =
          allowedModes === undefined
            ? entry.modes
            : Object.freeze(entry.modes.filter((mode) => allowedModes.has(mode)));
        if (modes.length === 0) continue;

        if (modes === entry.modes) {
          narrowedEntries.push(entry);
          continue;
        }
        const hasDirect = modes.includes("direct");
        const { outputSchema, errorSchema, request, ...rest } = entry;
        narrowedEntries.push(
          Object.freeze({
            ...rest,
            modes,
            ...(modes.includes("request") && request ? { request } : {}),
            ...(hasDirect && outputSchema !== undefined ? { outputSchema } : {}),
            ...(hasDirect && errorSchema !== undefined ? { errorSchema } : {}),
          }),
        );
      }
      return buildDiscoveryCatalog(bindingDigest, narrowedEntries);
    },
  });
}

export type TypedToolMedia = Readonly<{
  kind: "image" | "audio" | "video" | "file";
  mimeType: string;
  path?: string;
  url?: string;
  base64?: string;
  alt?: string;
  width?: number;
  height?: number;
}>;

export type TypedToolUiCardField = Readonly<{
  label: string;
  value: string;
}>;

export type TypedToolUiCard = Readonly<{
  kind: string;
  title: string;
  subtitle?: string;
  fields?: readonly TypedToolUiCardField[];
  data?: JsonValue;
}>;

export type SpillFormat = "json" | "ndjson" | "text" | "html" | "dom";

export type SpilledArtifactRef = Readonly<{
  id: string;
  path?: string;
  bytes: number;
  sha256: Sha256Digest;
  format: SpillFormat;
  queryHints: readonly string[];
  preview: string;
}>;

export type TypedToolOutput<T = JsonValue> = Readonly<{
  value: T;
  modelOutput: string;
  uiCard?: TypedToolUiCard;
  media?: readonly TypedToolMedia[];
  spilled?: SpilledArtifactRef;
}>;

export type SpillWriteRequest = Readonly<{
  id: string;
  content: string;
  format: SpillFormat;
  sha256: Sha256Digest;
}>;

export type SpillSink = Readonly<{
  write(request: SpillWriteRequest): Promise<string> | string;
}>;

export type TruncateToolOutputOptions = Readonly<{
  maxBytes: number;
  format?: SpillFormat;
  sink?: SpillSink;
  id?: string;
}>;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/u, "");
}

function buildQueryHints(content: string, format: SpillFormat, path?: string): readonly string[] {
  const target = path ?? "<artifact>";
  switch (format) {
    case "json": {
      const hints: string[] = [];
      try {
        const parsed = JSON.parse(content) as unknown;
        if (Array.isArray(parsed)) {
          hints.push(`Array of ${parsed.length} items — inspect slice: jq '.[0:10]' ${target}`);
        } else if (parsed && typeof parsed === "object") {
          const keys = Object.keys(parsed as Record<string, unknown>);
          hints.push(
            `Object with ${keys.length} top-level keys (${keys.slice(0, 8).join(", ")}${keys.length > 8 ? ", …" : ""})`,
          );
          hints.push(`Inspect keys or subtree: jq 'keys' ${target}`);
        }
      } catch {
        hints.push(`Inspect with jq or read slices of ${target}`);
      }
      return Object.freeze(hints);
    }
    case "ndjson": {
      const lines = content.split("\n").filter((line) => line.trim().length > 0).length;
      return Object.freeze([
        `${lines} NDJSON records — inspect first 10: head -n 10 ${target}`,
        `Filter records: jq -c 'select(...)' ${target}`,
      ]);
    }
    case "html":
    case "dom": {
      const lines = content.split("\n").length;
      return Object.freeze([
        `${lines} lines of ${format.toUpperCase()} — search tags/ids: rg -n 'id=|data-' ${target}`,
      ]);
    }
    case "text": {
      const lines = content.split("\n").length;
      return Object.freeze([
        `${lines} lines — read range: sed -n '1,80p' ${target}`,
        `Search text: rg -n '<pattern>' ${target}`,
      ]);
    }
  }
}

/** Construct a dual-audience tool output carrying structured value + model summary + optional UI/media. */
export function createTypedToolOutput<T = JsonValue>(
  options: Readonly<{
    value: T;
    modelOutput?: string;
    uiCard?: TypedToolUiCard;
    media?: readonly TypedToolMedia[];
  }>,
): TypedToolOutput<T> {
  const modelOutput =
    options.modelOutput ??
    (typeof options.value === "string" ? options.value : JSON.stringify(options.value, null, 2));
  return Object.freeze({
    value: options.value,
    modelOutput,
    ...(options.uiCard === undefined ? {} : { uiCard: options.uiCard }),
    ...(options.media && options.media.length > 0 ? { media: Object.freeze([...options.media]) } : {}),
  });
}

/**
 * Enforce a strict byte budget on `modelOutput`, optionally spilling the full
 * payload to disk via `sink` and replacing `modelOutput` with a bounded preview
 * plus format-aware query hints.
 */
export async function truncateToolOutput<T = JsonValue>(
  output: TypedToolOutput<T>,
  options: TruncateToolOutputOptions,
): Promise<TypedToolOutput<T>> {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1) {
    throw new RangeError("maxBytes must be a positive integer");
  }
  const maxBytes = options.maxBytes;
  const fullBytes = utf8ByteLength(output.modelOutput);
  if (fullBytes <= maxBytes) return output;

  const format: SpillFormat = options.format ?? "json";
  const id = options.id ?? createRequestId("art");
  const digest = hashJson("boundary.harness.spill/v1", output.modelOutput);
  const spilledPath = options.sink
    ? await options.sink.write({ id, content: output.modelOutput, format, sha256: digest })
    : undefined;
  const queryHints = spilledPath ? buildQueryHints(output.modelOutput, format, spilledPath) : [];

  const label = `[Output truncated: ${fullBytes} bytes exceeded ${maxBytes}-byte budget]`;
  let footer = truncateUtf8(label, maxBytes);
  for (const line of [
    ...(spilledPath ? [`Full output spilled to: ${spilledPath}`] : []),
    ...queryHints.map(hint => `Hint: ${hint}`),
  ]) {
    if (utf8ByteLength(footer) + 1 + utf8ByteLength(line) <= maxBytes) footer += `\n${line}`;
  }
  const previewBudget = Math.max(0, maxBytes - utf8ByteLength(footer) - 4);
  const preview = truncateUtf8(output.modelOutput, previewBudget);
  const spilled: SpilledArtifactRef = Object.freeze({
    id,
    ...(spilledPath === undefined ? {} : { path: spilledPath }),
    bytes: fullBytes,
    sha256: digest,
    format,
    queryHints,
    preview,
  });

  return Object.freeze({
    ...output,
    modelOutput: preview ? `${preview}…\n${footer}` : footer,
    spilled,
  });
}

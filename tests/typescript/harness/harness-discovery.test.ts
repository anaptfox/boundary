import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { b, createHost, defineInteraction } from "@foxworth/boundary";
import {
  createDiscoveryCatalog,
  createTypedToolOutput,
  truncateToolOutput,
} from "../../../packages/harness/core/index";
import { createFileSpillSink } from "../../../packages/harness/node/index";

describe("Boundary Harness progressive discovery & TypedToolOutput spill", () => {
  const status = defineInteraction({
    id: "app.status",
    summary: "Check warm daemon status",
    description: "Returns health, active revision, and runtime capabilities.",
    output: b.object({ ok: b.boolean() }),
    reads: ["daemon"],
    changes: [],
  });

  const inspect = defineInteraction({
    id: "app.inspect",
    summary: "Inspect target metadata",
    description: "Reads structural declarations without booting heavy renderers.",
    input: b.object({ target: b.string() }),
    output: b.object({ items: b.array(b.string()) }),
    reads: ["workspace.files"],
    changes: [],
  });

  const exportItem = defineInteraction({
    id: "app.export",
    summary: "Export deliverable artifact",
    description: "Starts a backgroundable export job.",
    input: b.object({ target: b.string(), format: b.string() }),
    output: b.object({ jobId: b.string() }),
    reads: ["workspace.files"],
    changes: ["artifacts"],
  });

  const accept = defineInteraction({
    id: "app.accept",
    summary: "Accept visual baseline (owner only)",
    description: "Promotes a previewed candidate into the accepted baseline.",
    input: b.object({ previewToken: b.string() }),
    output: b.object({ accepted: b.boolean() }),
    reads: ["baselines"],
    changes: ["baselines"],
  });

  it("exposes a compact core surface, searches full catalog, describes on demand, and hides ownerOnly ops", () => {
    const host = createHost(
      { status, inspect, exportItem, accept },
      {
        installationId: "installation:harness:disc",
        realizationVersion: "1",
        handlers: {
          status: () => ({ ok: true }),
          inspect: () => ({ items: [] }),
          exportItem: () => ({ jobId: "job_1" }),
          accept: () => ({ accepted: true }),
        },
        callers: {
          all: {
            direct: ["status", "inspect", "exportItem", "accept"],
            admit: () => true,
          },
        },
      },
    );

    const catalog = createDiscoveryCatalog(host.bindings.all, {
      core: ["app.status", "app.inspect"],
      ownerOnly: ["app.accept"],
      names: { "app.export": "export" },
      tags: {
        "app.export": ["deliverable", "job"],
        "app.inspect": ["metadata"],
      },
    });

    expect(catalog.totalOperations).toBe(4);
    expect(catalog.listCore().map((op) => op.interactionId)).toEqual([
      "app.inspect",
      "app.status",
    ]);

    // Owner-only ops are hidden from agent search & describe by default.
    expect(catalog.search("baseline")).toEqual([]);
    expect(() => createDiscoveryCatalog(host.bindings.all, {
      names: Object.fromEntries(catalog.listAll().map(op => [op.interactionId, "duplicate"])),
    })).toThrow("ambiguous");
    expect(catalog.describe("app.accept")).toBeUndefined();
    expect(catalog.isOwnerOnly("app.accept")).toBe(true);

    // Owner callers can inspect owner-only ops explicitly.
    const ownerDetail = catalog.describe("app.accept", { includeOwnerOnly: true });
    expect(ownerDetail?.ownerOnly).toBe(true);

    // Non-core ops are discoverable via search & described with full Boundary JSON Schema.
    const found = catalog.search("deliverable");
    expect(found.map((op) => op.name)).toEqual(["export"]);
    expect(catalog.search("metadata", { readOnlyOnly: true }).map((op) => op.interactionId)).toEqual([
      "app.inspect",
    ]);

    const detail = catalog.describe("export");
    expect(detail).toBeDefined();
    expect(detail?.readOnly).toBe(false);
    expect(detail?.reads).toEqual(["workspace.files"]);
    expect(detail?.changes).toEqual(["artifacts"]);
    expect(detail?.inputSchema).toMatchObject({
      type: "object",
      required: ["target", "format"],
    });
  });

  it("spills oversized TypedToolOutput to disk (0600) with format-aware query hints", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "boundary-harness-spill-"));
    try {
      const largePayload = {
        items: Array.from({ length: 80 }, (_, index) => ({
          id: `item-${index}`,
          summary: `Long payload description number ${index} `.repeat(4),
        })),
        meta: { version: 1, total: 80 },
      };

      const output = createTypedToolOutput({
        value: largePayload,
        uiCard: { kind: "summary", title: "80 items" },
        media: [{ kind: "image", mimeType: "image/png", path: "/tmp/preview.png" }],
      });

      const sink = createFileSpillSink({ dir });
      const truncated = await truncateToolOutput(output, {
        maxBytes: 600,
        format: "json",
        sink,
        id: "inspect-001",
      });

      expect(truncated.spilled).toBeDefined();
      expect(truncated.spilled?.path).toBe(path.join(dir, "inspect-001.json"));
      expect(truncated.spilled?.sha256).toMatch(/^sha256:[0-9a-f]{64}$/u);
      expect(truncated.modelOutput).toContain("Output truncated:");
      expect(truncated.modelOutput).toContain("jq 'keys'");
      expect(truncated.value).toBe(largePayload);
      expect(truncated.uiCard?.title).toBe("80 items");
      expect(truncated.media).toHaveLength(1);

      const written = readFileSync(truncated.spilled!.path!, "utf8");
      expect(JSON.parse(written)).toEqual(largePayload);
      if (process.platform !== "win32") {
        expect(statSync(truncated.spilled!.path!).mode & 0o777).toBe(0o600);
      }

      // Small payloads stay untouched.
      const small = createTypedToolOutput({ value: { ok: true } });
      const untouched = await truncateToolOutput(small, { maxBytes: 1024, sink });
      expect(untouched.spilled).toBeUndefined();
      expect(untouched).toBe(small);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("keeps tiny and multibyte previews inside their requested UTF-8 budget", async () => {
  const output = { value: "complete", modelOutput: "🎞️".repeat(1000) };
  for (const maxBytes of [1, 64, 105, 256]) {
    const result = await truncateToolOutput(output, { maxBytes });
    expect(Buffer.byteLength(result.modelOutput)).toBeLessThanOrEqual(maxBytes);
    expect(result.value).toBe("complete");
    expect(result.spilled?.queryHints).toEqual([]);
  }
});

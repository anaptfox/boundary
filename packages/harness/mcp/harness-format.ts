import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { AdapterError } from "@foxworth/boundary/handoff";
import {
  truncateToolOutput,
  createRequestId,
  type HarnessDiscoveryDetail,
  type HarnessEnvelope,
  type SpillFormat,
  type SpillSink,
  type TypedToolOutput,
} from "../core/index";
import { hashJson, type JsonValue } from "@foxworth/boundary/program";

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]*$/u;

type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string };

export function detachedSchema(schema: JsonSchemaType): JsonSchemaType {
  return structuredClone(schema) as JsonSchemaType;
}

export function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.-]+/gu, "_");
  const prefixed = /^[A-Za-z]/u.test(cleaned) ? cleaned : `op_${cleaned}`;
  if (!TOOL_NAME.test(prefixed)) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      "createHarnessMcpServer.toolName",
      `unable to derive valid MCP tool name from "${name}"`,
    );
  }
  return prefixed;
}

function isTypedToolOutput(value: unknown): value is TypedToolOutput<JsonValue> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "value" in value &&
    typeof (value as { modelOutput?: unknown }).modelOutput === "string"
  );
}

type FormatOptions = Readonly<{
  maxInlineBytes?: number;
  maxResultBytes?: number;
  spillSink?: SpillSink;
  spillFormat?: SpillFormat;
}>;

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;

export function validateResultBudget(limit: number | undefined) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1024)) {
    throw new RangeError("maxResultBytes must be an integer of at least 1024 bytes");
  }
}

/** Budget the complete MCP tool result, including JSON consumed by script-aware agents. */
export async function envelopeToMcpResult(envelope: HarnessEnvelope<JsonValue>, options: FormatOptions) {
  const limit = options.maxResultBytes;
  validateResultBudget(limit);
  const result = await formatResult(envelope, options).catch(() =>
    formatResult({
      ...envelope, warnings: [...(envelope.warnings ?? []),
        { code: "SPILL_FAILED", message: "Artifact unavailable. Delivery is unchanged." }],
    }, { ...options, spillSink: undefined }),
  );
  if (limit === undefined || bytes(result) <= limit) return result;

  // An overlong externally supplied ID must not consume the minimum receipt budget.
  const requestId = bytes(envelope.requestId) <= 192 ? envelope.requestId : "[oversized ID omitted]";
  const { delivery, ok } = envelope;
  const error = !envelope.ok ? {
    code: bytes(envelope.error.code) <= 96 ? envelope.error.code : "ERROR_CODE_OMITTED",
    disposition: envelope.error.disposition, haltTurn: envelope.error.haltTurn, retry: envelope.error.retry,
    message: "Details omitted",
  } : undefined;
  const compact = (summary: string, artifact?: { path: string; sha256: string }) => ({
    content: [{ type: "text" as const, text:
      `${delivery} · ${requestId}${error ? " · " + error.code : ""} · Output omitted${summary ? "\n" + summary : ""}${artifact ? "\n" + artifact.path : ""}` }],
    structuredContent: {
      ok, requestId, delivery, truncated: true, ...(error ? { error } : { value: null }),
      ...(artifact ? { artifact } : {}),
    } as Record<string, unknown>,
    ...(!ok ? { isError: true as const } : {}),
  });
  // Store the entire original envelope, not only a text preview missing structured fields.
  let artifact: { path: string; sha256: string } | undefined;
  if (options.spillSink) {
    try {
      const content = JSON.stringify(envelope);
      const sha256 = hashJson("boundary.harness.spill/v1", content);
      const path = await options.spillSink.write({ id: createRequestId("result"), content, format: "json", sha256 });
      if (path && bytes(compact("", { path, sha256 })) <= limit) artifact = { path, sha256 };
    } catch {
      // Report omission without inventing a reference or altering the known delivery.
    }
  }
  const summary = envelope.ok
    ? (isTypedToolOutput(envelope.value) ? envelope.value.modelOutput : "")
    : envelope.error.message;
  let preview = summary.slice(0, Math.min(limit, 2048));
  while (preview && bytes(compact(preview, artifact)) > limit) {
    preview = preview.slice(0, Math.floor(preview.length / 2));
  }
  return compact(preview.replace(/[\uD800-\uDBFF]$/u, ""), artifact);
}

async function formatResult(envelope: HarnessEnvelope<JsonValue>, options: FormatOptions) {
  if (!envelope.ok) {
    const lines = [
      `${envelope.delivery} · ${envelope.requestId}`,
      `Error [${envelope.error.code}] (${envelope.error.disposition}, delivery: ${envelope.delivery}, retry: ${envelope.error.retry}${envelope.error.haltTurn ? ", haltTurn: true" : ""}): ${envelope.error.message}`,
    ];
    if (envelope.error.recovery) lines.push(`Recovery: ${envelope.error.recovery}`);
    if (envelope.warnings?.length) {
      for (const w of envelope.warnings) lines.push(`Warning [${w.code}]: ${w.message}`);
    }
    return {
      content: [{ type: "text" as const, text: lines.join("\n") }],
      structuredContent: envelope as unknown as Record<string, unknown>,
      isError: true as const,
    };
  }

  let effectiveValue = envelope.value;
  const content: McpContentBlock[] = [];

  if (isTypedToolOutput(envelope.value)) {
    const output =
      options.maxInlineBytes !== undefined && !envelope.value.spilled
        ? await truncateToolOutput(envelope.value, {
            maxBytes: options.maxInlineBytes,
            format: options.spillFormat ?? "json",
            sink: options.spillSink,
          })
        : envelope.value;
    effectiveValue = output as unknown as JsonValue;
    content.push({ type: "text", text: output.modelOutput });

    if (output.media) {
      for (const item of output.media) {
        if (item.kind === "image" && item.base64) {
          content.push({ type: "image", data: item.base64, mimeType: item.mimeType });
        } else if (item.kind === "audio" && item.base64) {
          content.push({ type: "audio", data: item.base64, mimeType: item.mimeType });
        } else {
          const ref = item.path ?? item.url ?? item.alt ?? item.kind;
          content.push({
            type: "text",
            text: `[media:${item.kind} ${item.mimeType}] ${ref}`,
          });
        }
      }
    }
  } else {
    const rawText =
      typeof envelope.value === "string"
        ? envelope.value
        : JSON.stringify(envelope.value, null, 2);
    if (options.maxInlineBytes !== undefined) {
      const wrapped = await truncateToolOutput(
        { value: envelope.value, modelOutput: rawText },
        {
          maxBytes: options.maxInlineBytes,
          format: options.spillFormat ?? "json",
          sink: options.spillSink,
        },
      );
      content.push({ type: "text", text: wrapped.modelOutput });
      if (wrapped.spilled) {
        effectiveValue = wrapped as unknown as JsonValue;
      }
    } else {
      content.push({ type: "text", text: rawText });
    }
  }

  if (envelope.warnings?.length) {
    content.push({
      type: "text",
      text: envelope.warnings
        .map((w) => `Warning [${w.code}]: ${w.message}`)
        .join("\n"),
    });
  }

  const first = content[0];
  if (first?.type === "text") {
    content[0] = { type: "text", text: `${envelope.delivery} · ${envelope.requestId}\n${first.text}` };
  }
  const finalEnvelope =
    effectiveValue === envelope.value
      ? envelope
      : Object.freeze({ ...envelope, value: effectiveValue });

  return {
    content,
    structuredContent: finalEnvelope as unknown as Record<string, unknown>,
  };
}

export function inputSchemaForDetail(detail: HarnessDiscoveryDetail): JsonSchemaType {
  if (detail.inputArity === 0) {
    return { type: "object", properties: {}, additionalProperties: false };
  }
  const schema = detail.inputSchema;
  if (
    schema === null ||
    typeof schema !== "object" ||
    Array.isArray(schema) ||
    schema.type !== "object"
  ) {
    throw new AdapterError(
      "UNSUPPORTED_SCHEMA",
      `${detail.interactionId}.inputSchema`,
      "MCP tools require an object-shaped input schema",
    );
  }
  return schema as JsonSchemaType;
}

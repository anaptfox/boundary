import { expect, it } from "vitest";
import { errorEnvelope, okEnvelope } from "../../../packages/harness/core";
import { envelopeToMcpResult } from "../../../packages/harness/mcp/harness-format";

const payload = { items: ["large-private-body".repeat(4096)], media: [{ kind: "image", mimeType: "image/png", base64: "A".repeat(4096) }] };

it("bounds both agent renderings including media, escaped JSON and errors", async () => {
  const success = okEnvelope({ ...payload, value: payload.items, modelOutput: "🎞️".repeat(1000) },
    { requestId: "req-save", delivery: "awaiting_confirmation" });
  const failure = errorEnvelope({ code: "FAIL", disposition: "fault", retry: "never",
    message: "x".repeat(5000) }, { requestId: "req-fail", delivery: "unknown" });
  for (const envelope of [success, failure, okEnvelope(payload), errorEnvelope({
    code: "DECLARED", disposition: "declared_error", retry: "after-correction", message: "💿".repeat(5000),
  })]) {
    const result = await envelopeToMcpResult(envelope, { maxResultBytes: 1024 });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
    const blocks = result.content.map(block => block.type === "text" ? block.text : "").join("");
    for (const display of [blocks, blocks + JSON.stringify(result.structuredContent)]) {
      expect(display).toContain(envelope.delivery);
      expect(display).toContain(envelope.requestId);
      expect(display).not.toContain("large-private-body");
    }
    expect(result.structuredContent.truncated).toBe(true);
    expect(result.structuredContent.artifact).toBeUndefined();
  }
  const full = await envelopeToMcpResult(success, {});
  expect(full.structuredContent).toEqual(success);
  let stored = "";
  const spilled = await envelopeToMcpResult(success, { maxResultBytes: 1024, spillSink: {
    write({ content }) { stored = content; return "/authorized/artifact"; },
  } });
  expect(JSON.parse(stored)).toEqual(success);
  expect(spilled.structuredContent.artifact).toMatchObject({ path: "/authorized/artifact" });
  expect(Buffer.byteLength(JSON.stringify(spilled))).toBeLessThanOrEqual(1024);
  const unavailable = await envelopeToMcpResult(success, {
    maxInlineBytes: 300, maxResultBytes: 1024, spillSink: { write() { throw new Error("disk"); } },
  });
  expect(unavailable.structuredContent).toMatchObject({ delivery: "awaiting_confirmation", truncated: true });
  expect(unavailable.structuredContent.artifact).toBeUndefined();
  await expect(envelopeToMcpResult(success, { maxResultBytes: 100 })).rejects.toThrow("1024");
});

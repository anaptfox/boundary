import { checkStoredGrant } from "./grants.mjs";
import { createServer } from "node:http";
import { once } from "node:events";
import { fetchTransport } from "@foxworth/boundary/http";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHandoffInvocation, validateHandoffResponse, validateProjectionBindingManifest } from "@foxworth/boundary/handoff";
import { hashJson } from "@foxworth/boundary/program";
import framing from "../../../conformance/v1/http-framing.json" with { type: "json" };
import rejection from "../../../conformance/v1/handoff-rejection.json" with { type: "json" };
import bounds from "../../../conformance/v1/handoff-bounds.json" with { type: "json" };
import reach from "../../../conformance/v1/reach.json" with { type: "json" };
import responseCases from "../../../conformance/v1/handoff-response.json" with { type: "json" };

function run(op, data) {
  return execFileSync(process.argv[2], [], { input: JSON.stringify({ op, ...data }), encoding: "utf8", timeout: 5000 });
}
for (const { name, expected, input } of reach.cases) {
  const line = run("reach", { ...input, transports: [...input.transports, ...input.transports] });
  assert(line.endsWith("\n"));
  const record = { ...input, version: 1, ...expected };
  assert.deepEqual(JSON.parse(line), { op: "register", record }, name);
  const list = records => run("bus", { body: JSON.stringify({ status: "ok", records }) });
  assert.deepEqual(JSON.parse(list([record])), [record]);
  assert.equal(list([{ ...record, installationId: "changed" }]), "rejected");
}
for (const { expected, name, ...input } of reach.refusals) {
  assert.equal(run("reach", input), expected.status, name);
}
for (const { name, limits } of bounds.invalidLimits) {
  assert.equal(run("bounds", { limits: { ...bounds.defaults, ...limits }, body: "{}" }), "INVALID_HANDOFF_LIMITS", name);
}
function generate(g) {
  switch (g.kind) {
    case "nested-object": return '{"k":'.repeat(g.depth) + '0' + '}'.repeat(g.depth);
    case "wide-object": return JSON.stringify(Object.fromEntries(Array.from({ length: g.keys }, (_, i) => [i, i])));
    case "wide-array": return JSON.stringify(Array(g.length).fill(0));
    case "matrix": return JSON.stringify(Array(g.rows).fill(Array(g.cols).fill(0)));
    default: assert.fail(g.kind);
  }
}
for (const row of bounds.cases) {
  const body = row.rawJson ?? (row.generate ? generate(row.generate) : JSON.stringify(row.payload));
  assert.equal(run("bounds", { body, limits: row.limits }), row.accepted ? "accepted" : row.code, row.name);
}

for (const row of framing.statusForOutcome) assert.equal(+run("status", row.result), row.status, row.name);
for (const row of rejection.requestOutcomeConflictMappings) {
  assert.equal(+run("status", { kind: row.outcomeResultKind, cause: row.outcomeCause }), row.httpStatus);
}
for (const row of rejection.diagnosticCodes) assert.equal(+run("conflict", { code: row.code }), row.httpStatus, row.code);
for (const { name, body, status, expected, code, path } of framing.rejections.clientClassification.cases) {
  const result = run("rejection", { body, status });
  if (expected === "unknown") assert.equal(result, "unknown", name);
  else assert.deepEqual(JSON.parse(result), { code, path, issues: [] }, name);
}
for (const { name, envelope, expected } of rejection.issuesPreservationCases) {
  const result = run("rejection", { body: JSON.stringify(envelope), status: 400 });
  assert.deepEqual(JSON.parse(result), { code: expected.code, path: expected.path, issues: expected.issues ?? [] }, name);
}

const frame = (method, path, data = {}) => JSON.parse(run("http", { method, path, ...data }));
const first = frame("GET", "/api/manifest");
assert.equal(first.status, 200);
assert.equal(first.type, framing.contentType.response);
assert.equal(first.cache, "no-cache");
const manifest = validateProjectionBindingManifest(JSON.parse(first.body));
assert.equal(first.etag, JSON.stringify(manifest.bindingDigest));
const cached = frame("GET", "/api/manifest", { etag: first.etag });
assert.equal(cached.status, 304);
assert.equal(cached.body, "");
assert.equal(cached.etag, first.etag);
for (const [method, path] of [["GET", "/api/invoke"], ["POST", "/api/manifest"], ["GET", "/manifest"]]) {
  assert.equal(frame(method, path).status, 404);
}
assert.equal(frame("POST", "/api/invoke", { body: "{" }).status, 400);
const invoke = req => frame("POST", "/api/invoke", { body: JSON.stringify(req) });
const invocation = await createHandoffInvocation(manifest, "app.live", "direct", null);
const good = invoke(invocation);
assert.equal(good.status, 200);
const response = JSON.parse(good.body);
await validateHandoffResponse(manifest, invocation, response);
assert.deepEqual(JSON.parse(run("reply", { manifest, invocation, response })), { kind: "returned", value: "v1" });
for (const { field, replacement } of responseCases.cases) {
  assert.equal(run("reply", { manifest, invocation, response: { ...response, [field]: replacement } }), "rejected", field);
}
assert.equal(invoke({ ...invocation, input: {} }).status, 400);
assert.equal(invoke({ ...invocation, installationId: "stale" }).status, 409);
assert.equal(invoke({ ...invocation, requestMeta: {} }).status, 400);
const request = await createHandoffInvocation(manifest, "app.promote", "request", { version: "next" });
const proposed = invoke(request);
assert.equal(proposed.status, 202);
await validateHandoffResponse(manifest, request, JSON.parse(proposed.body));
const denied = invoke(await createHandoffInvocation(manifest, "app.promote", "direct", { version: "next" }));
assert.equal(denied.status, 403);
const meta = requestMeta => run("meta", { manifest, invocation: { ...request, requestMeta } });
const valid = { idempotencyKey: "build/123", preconditions: { version: "prev" } };
assert.deepEqual(JSON.parse(meta(valid)), valid);
for (const bad of [null, { idempotencyKey: "a b" }, { idempotencyKey: "x".repeat(257) }, { preconditions: null }, { owner: true }]) {
  assert.equal(meta(bad), "rejected");
}
// Reseal the outer envelope to ensure inner validation really runs.
for (const corrupt of [
  m => { m.actualProgram.interactions[0].contract.outputSchema = {}; },
  m => { m.interactions[0].inputArity = 1; },
  m => { m.actualCatalog.interactions[0].direct.realizationId = "substituted"; },
  m => { m.interactions.reverse(); },
  m => { m.interactions.pop(); },
  m => { m.interactions.at(-1).request.previewSchema = {}; },
]) {
  const body = structuredClone(manifest);
  delete body.bindingDigest;
  corrupt(body);
  const bindingDigest = hashJson("boundary.projection-binding/v1", body);
  assert.equal(run("manifest", { manifest: { ...body, bindingDigest } }), "rejected");
}
console.log("Native HTTP framing, bounded Handoff, resealed manifest mutations, Reach and Bus checks passed.");

// Node owns the loopback socket. Blood chooses routes, headers, status and body.
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const result = frame(req.method, req.url, {
      body: Buffer.concat(chunks).toString("utf8"), etag: req.headers["if-none-match"],
    });
    res.statusCode = result.status;
    res.setHeader("content-type", result.type);
    if (result.etag) res.setHeader("etag", result.etag);
    if (result.cache) res.setHeader("cache-control", result.cache);
    res.end(result.body);
  } catch (error) {
    res.destroy(error);
  }
});
server.listen(0, "127.0.0.1");
try {
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/api";
  const client = fetchTransport({ baseUrl });
  assert.deepEqual(await client.inspect(), manifest);
  assert.deepEqual(await client.inspect({ ifNoneMatch: first.etag }), { notModified: true, etag: first.etag });
  for (const sent of [invocation, request]) {
    const result = await validateHandoffResponse(manifest, sent, await client.invoke(sent));
    assert.equal(result.result.kind, sent.mode === "request" ? "proposed" : "returned");
  }
  await assert.rejects(client.invoke({ ...invocation, installationId: "stale" }),
    error => error.code === "STALE_INSTALLATION" && error.certainty === "not-started");
  console.log("TypeScript fetchTransport verified cache, direct, proposal and stale installation over loopback HTTP.");
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
await checkStoredGrant(run);

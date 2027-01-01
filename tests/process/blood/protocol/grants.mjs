import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { createGrantRegistry, hashGrantToken, computeGrantSnapshotDigest } from "../../../../packages/harness/core/index.ts";
import { validateProjectionBindingManifest } from "@foxworth/boundary/handoff";

export async function checkStoredGrant(run) {
  const manifest = validateProjectionBindingManifest(JSON.parse(run("grant", { action: "inspect" })));
  const now = "2026-11-10T00:00:00.000Z";
  const expiresAt = "2026-11-11T00:00:00.000Z";
  const registry = createGrantRegistry({ manifest, clock: () => now });
  const { grant } = await registry.createGrant({
    label: "Stored reviewer", interactions: ["app.live"], expiresAt,
    scope: { locations: ["local"], resources: ["\uE000", "🦊", "a"], metadata: { owner: false } },
  });
  const { token, ...stored } = grant;
  const path = join(dirname(process.argv[2]), "grants.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE grants (id TEXT PRIMARY KEY, hash TEXT, record TEXT)");
  db.prepare("INSERT INTO grants VALUES (?, ?, ?)").run(grant.grantId, hashGrantToken(token), JSON.stringify(stored));
  db.close();
  function visit(patch = {}) {
    const connection = new DatabaseSync(path, { readOnly: true });
    const row = connection.prepare("SELECT * FROM grants WHERE id = ?").get(grant.grantId);
    connection.close();
    assert.ok(!JSON.stringify(row).includes(token));
    return run("grant", { stored: JSON.parse(row.record), hash: row.hash, token, now, location: "local", ...patch });
  }
  assert.equal(visit(), '"v1"');
  assert.equal(visit(), '"v1"');
  const drift = { ...stored, bindingDigest: "sha256:" + "f".repeat(64) };
  for (const patch of [
    { token: "unknown" }, { now: expiresAt }, { now: "invalid" }, { location: "remote" },
    { stored: { ...stored, label: "changed" } }, { stored: { ...stored, token } },
    { stored: { ...drift, snapshotDigest: computeGrantSnapshotDigest(drift) } },
    { removedOn: 2 }, { removedOn: 4 },
  ]) assert.equal(visit(patch), "rejected");
  const next = new DatabaseSync(path);
  next.prepare("UPDATE grants SET record = ? WHERE id = ?").run(JSON.stringify({ ...stored, revokedAt: now }), grant.grantId);
  next.close();
  assert.equal(visit(), "rejected");
  console.log("TS hash-only SQLite grants survived process restarts in Blood and rejected scope drift, expiry and revocation.");
}

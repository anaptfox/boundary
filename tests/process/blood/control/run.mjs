// A single-document host. Blood owns all lifecycle decisions. The host owns
// authenticated commands, SQLite CAS, the actual mutation and its evidence.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compile } from "./compile.mjs";

const source = import.meta.dirname;

function open(dir, name) {
  const db = new DatabaseSync(join(dir, name));
  db.exec(`
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS journal (
      requester TEXT, interaction TEXT, key TEXT, revision INTEGER NOT NULL, record TEXT NOT NULL,
      PRIMARY KEY(requester, interaction, key)
    );
    CREATE TABLE IF NOT EXISTS document (id INTEGER PRIMARY KEY, body TEXT, applications INTEGER);
    INSERT OR IGNORE INTO document VALUES (1, 'before', 0);
    CREATE TABLE IF NOT EXISTS ledger (attempt TEXT PRIMARY KEY, output TEXT NOT NULL);
  `);
  const document = () => db.prepare("SELECT * FROM document WHERE id=1").get();
  const slot = ["requester", "doc.update", "once"];
  const where = "requester=? AND interaction=? AND key=?";
  function read() {
    const result = db.prepare("SELECT record FROM journal WHERE " + where).get(...slot);
    return result ? JSON.parse(result.record) : null;
  }
  function cas(before, row) {
    const encoded = JSON.stringify(row);
    if (!before) return db.prepare("INSERT OR IGNORE INTO journal VALUES (?,?,?,?,?)")
      .run(...slot, row.revision, encoded).changes === 1;
    return db.prepare("UPDATE journal SET record=?, revision=? WHERE " + where + " AND revision=?")
      .run(encoded, row.revision, ...slot, before.revision).changes === 1;
  }

  function step(action, now = 100, owner = "executor", fence = 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const before = read();
      const evidence = action === "settle"
        ? db.prepare("SELECT output FROM ledger WHERE attempt=?").get(before.attemptId)?.output ?? null
        : null;
      const input = JSON.stringify({ action, row: before, now, owner, fence, body: document().body, evidence });
      const result = JSON.parse(execFileSync(join(dir, "host"), [], { input, encoding: "utf8", timeout: 5_000 }));
      const { row, permit } = result;
      if (before?.revision !== row.revision) {
        assert.equal(row.revision, (before?.revision ?? 0) + 1);
        assert.ok(cas(before, row), "lost journal CAS");
      }
      // The write, its evidence and the consumed permission are under the
      // same SQLite fence. A stale worker cannot pass a separate check then
      // race another connection's recovery claim.
      if (action === "apply" && permit) {
        const output = row.proposal.request.input;
        db.prepare("UPDATE document SET body=?, applications=applications+1 WHERE id=1").run(output);
        db.prepare("INSERT INTO ledger VALUES (?,?)").run(row.attemptId, output);
      }
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function execute(crash, loseResponse = false) {
    const started = step("start");
    if (!started.permit) return started;
    if (crash === "attempt") process.kill(process.pid, "SIGKILL");
    const applied = step("apply", 101, "executor", started.row.fence);
    if (crash === "effect") process.kill(process.pid, "SIGKILL");
    if (!applied.permit || loseResponse) return applied;
    const settled = step("settle", 102, "executor", applied.row.fence);
    if (crash === "receipt") process.kill(process.pid, "SIGKILL");
    return settled;
  }
  function recover(now) {
    const claimed = step("claim", now, "recovery");
    if (!claimed.permit) return claimed;
    return step("settle", now + 1, "recovery", claimed.row.fence);
  }
  return { db, step, read, cas, document, execute, recover };
}

function seed(host) {
  const { preview, row } = host.step("plan");
  const { proposalDigest, ...publicFields } = preview;
  for (const key of ["state", "baseline", "input", "revocationKey", "idempotencyKey", "preconditions"]) {
    assert.equal(Object.hasOwn(preview, key), false);
  }
  const full = { ...publicFields, state: "secret", baseline: "before", input: "after",
    revocationKey: "root", idempotencyKey: "once", preconditions: "before" };
  const canonical = JSON.stringify(full, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  const digest = createHash("sha256").update("boundary.control-proposal/v1\0").update(canonical).digest("hex");
  assert.equal(proposalDigest, "sha256:" + digest);
  assert.equal(row.proposalDigest, proposalDigest);
  assert.equal(host.step("approve").status, "approved");
  assert.equal(host.step("grant").status, "granted");
  assert.equal(host.document().applications, 0);
}

function run(dir) {
  compile(dir, source, "document", "document.main", "document.blood");
  const evidence = JSON.parse(readFileSync(join(source, "../../../conformance/v1/control-recovery.json"), "utf8"));
  assert.equal(evidence.version, 1);
  assert.ok(evidence.cases.length > 0);
  for (const trace of evidence.cases) {
    const host = open(dir, trace.id);
    try {
      seed(host);
      assert.equal(host.execute(undefined, trace.loseEffectResponse).status, trace.initial);
      assert.equal(host.execute().status, trace.replay);
      assert.equal(host.recover(151).status, trace.afterLeaseExpiry);
      assert.equal(host.document().applications, trace.applyCalls);
    } finally { host.db.close(); }
  }

  for (const crash of ["attempt", "effect", "receipt"]) {
    const host = open(dir, crash);
    try { seed(host); } finally { host.db.close(); }
    const child = spawnSync(process.execPath, [import.meta.filename, "--child", dir, crash], {
      encoding: "utf8", timeout: 15_000,
    });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    const recovered = open(dir, crash);
    try {
      const before = recovered.read();
      const replay = recovered.execute();
      assert.equal(replay.status, crash === "receipt" ? "completed" : "uncertain");
      assert.deepEqual(replay.row, before);
      assert.equal(recovered.recover(120).permit, false);
      // A later writer can create the desired body without this effect, or
      // overwrite it. Only the ledger can distinguish the two cases.
      const changed = crash === "attempt" ? "after" : "unrelated";
      recovered.db.prepare("UPDATE document SET body=?").run(changed);
      const final = recovered.recover(151);
      assert.equal(final.status, crash === "attempt" ? "not-applied" : "completed");
      if (crash !== "attempt") assert.equal(final.row.output, "after");
      assert.equal(recovered.document().body, changed);
      const again = recovered.execute();
      assert.deepEqual(again.row, final.row);
      assert.deepEqual(again.receipt, final.receipt);
      if (crash === "attempt") assert.equal(final.receipt, null);
      else {
        assert.equal(final.receipt.proposalDigest, before.proposalDigest);
        assert.equal(final.receipt.output, "after");
        assert.equal(final.receipt.attemptId, before.attemptId);
        assert.equal(Object.hasOwn(final.receipt, "state"), false);
      }
      assert.equal(recovered.document().applications, crash === "attempt" ? 0 : 1);
    } finally { recovered.db.close(); }
  }

  const first = open(dir, "race");
  const second = open(dir, "race");
  try {
    seed(first);
    const stale = first.step("start").row;
    assert.equal(second.recover(151).status, "not-applied");
    assert.equal(first.cas(stale, stale), false);
    assert.equal(first.step("apply", 101, "executor", stale.fence).permit, false);
    assert.equal(first.document().applications, 0);
    assert.equal(first.read().fence, 2);
  } finally { first.db.close(); second.db.close(); }
  console.log(`Blood Control passed ${evidence.cases.length} reviewed traces, 3 SIGKILL recoveries and stale-writer fencing`);
}

if (process.argv[2] === "--child") {
  const [, , , dir, crash] = process.argv;
  open(dir, crash).execute(crash);
  throw new Error("crash point missed");
} else {
  const dir = mkdtempSync(join(tmpdir(), "boundary-blood-control-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

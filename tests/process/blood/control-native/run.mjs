// Real end-to-end native Blood durable Control proof.
// Blood owns HostBinding admission, the durable flock+fsync Control journal
// (boundary-control), the durable document + effect ledger, hash-chained
// receipts, execution evidence, and real SIGKILL crash injection.
// Node is ONLY the process harness spawning the compiled native binary and
// asserting portable contract/conformance invariants.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = import.meta.dirname;
const repoRoot = join(source, "../../../..");
const bloodBin = process.env.BLOOD_BIN ?? "blood";

function buildNativeHost(root) {
  const home = join(root, "home");
  const ws = join(root, "ws");
  const bin = join(root, "control-native");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(ws, "control-native"), { recursive: true });
  const archive = join(root, "source.tar.gz");
  execFileSync("sh", ["scripts/build/blood.sh", archive], { cwd: repoRoot });
  execFileSync("tar", ["-xf", archive, "-C", ws]);
  for (const file of ["main.blood", "package.blood"]) {
    copyFileSync(join(source, file), join(ws, "control-native", file));
  }
  writeFileSync(join(ws, "workspace.blood"), 'Workspace { members: ["blood", "blood-control", "control-native"] }\n');
  execFileSync(bloodBin, ["build", "control_native.main", "-o", bin], {
    cwd: ws,
    env: { ...process.env, HOME: home },
    timeout: 120_000,
    stdio: "inherit",
  });
  return bin;
}

function invoke(bin, command) {
  const stdout = execFileSync(bin, [], {
    input: JSON.stringify(command),
    encoding: "utf8",
    timeout: 15_000,
  });
  return JSON.parse(stdout);
}

function invokeAsync(bin, command) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks = [];
    const errChunks = [];
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.stderr.on("data", chunk => errChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const stdout = Buffer.concat(chunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8");
      if (signal) return resolve({ signal, code, stdout, stderr, data: null });
      if (code !== 0) return reject(new Error(`native exited ${code}: ${stderr}`));
      resolve({ signal: null, code, stdout, stderr, data: JSON.parse(stdout) });
    });
    child.stdin.end(JSON.stringify(command));
  });
}

function verifyProposalDigest(proposal, expectedPrivate) {
  const { proposalDigest, ...publicFields } = proposal;
  for (const key of ["state", "baseline", "input", "revocationKey", "idempotencyKey", "preconditions"]) {
    assert.equal(Object.hasOwn(proposal, key), false, `public proposal leaked private field ${key}`);
  }
  const full = { ...publicFields, ...expectedPrivate };
  const canonical = JSON.stringify(full, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
      : v
  );
  const digest = createHash("sha256").update("boundary.control-proposal/v1\0").update(canonical).digest("hex");
  assert.equal(proposalDigest, `sha256:${digest}`);
  return proposalDigest;
}

function seedViaHostBinding(bin, storeDir, opts = {}) {
  const commandKey = opts.commandKey ?? "once";
  const body = opts.body ?? "after";
  const preconditions = opts.preconditions ?? "before";
  const proposalId = opts.proposalId ?? "p-1";
  const req = invoke(bin, {
    action: "request",
    store_dir: storeDir,
    command_key: commandKey,
    explicit_key: commandKey,
    body,
    preconditions,
    proposal_id: proposalId,
    created_at: 90,
  });
  assert.equal(req.certainty, "not-started");
  assert.equal(req.kind, "proposed");
  assert.equal(req.plans, 1);
  assert.equal(req.proposal.programDigest, req.program_digest);
  assert.notEqual(req.proposal.actualProgramDigest, req.program_digest);
  const digest = verifyProposalDigest(req.proposal, {
    state: "secret",
    baseline: preconditions,
    input: { command: commandKey, body },
    revocationKey: "root:requester",
    idempotencyKey: commandKey,
    preconditions,
  });
  const approved = invoke(bin, { action: "approve", store_dir: storeDir, digest });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, "approved");
  const granted = invoke(bin, {
    action: "grant",
    store_dir: storeDir,
    digest,
    grant_id: opts.grantId ?? "grant-1",
    expires_at: opts.expiresAt ?? 150,
  });
  assert.equal(granted.ok, true);
  assert.equal(granted.status, "granted");
  assert.equal(granted.document.applications, opts.expectedApplications ?? 0);
  return { digest, proposal: req.proposal };
}

async function run(root) {
  const bin = buildNativeHost(root);

  // 1. Real HostBinding request admission, schema/meta/spec checks, replay, conflict, and revocation tiers.
  {
    const store = join(root, "binding-request");
    // Unapproved surface denied before planning
    const denied = invoke(bin, { action: "request", store_dir: store, approved_surface: false });
    assert.equal(denied.kind, "denied");
    assert.equal(denied.plans, 0);
    // Forged revocationKey in requestMeta rejected at wire check
    const forged = invoke(bin, { action: "request", store_dir: store, forged_revocation_meta: true });
    assert.equal(forged.rejected_wire, true);
    // Tampered ControlImplementation rejected before dispatch
    const tampered = invoke(bin, { action: "request", store_dir: store, tamper_spec: true });
    assert.equal(tampered.rejected_spec, true);
    // Mismatched explicit idempotencyKey vs contract path rejected
    const badKey = invoke(bin, { action: "request", store_dir: store, command_key: "once", explicit_key: "wrong" });
    assert.equal(badKey.cause, "request-failed");
    // Stale precondition rejected before planning
    const stalePre = invoke(bin, { action: "request", store_dir: store, preconditions: "v0" });
    assert.equal(stalePre.cause, "precondition-failed");
    assert.equal(stalePre.plans, 0);

    // Valid proposal through HostBinding -> durably persisted on disk
    const { digest, proposal } = seedViaHostBinding(bin, store);

    // Exact replay from a fresh OS process hits durable journal with 0 extra plans
    const replay = invoke(bin, { action: "request", store_dir: store });
    assert.deepEqual(replay.proposal, proposal);
    assert.equal(replay.plans, 0);

    // Conflicting body on same idempotencyKey fails closed
    const conflict = invoke(bin, { action: "request", store_dir: store, body: "tampered" });
    assert.equal(conflict.cause, "idempotency-conflict");

    // Revoked authority root blocks replay
    const revokedRoot = invoke(bin, { action: "request", store_dir: store, active_root: false });
    assert.equal(revokedRoot.cause, "revoked");

    // Revoked Binding blocks caller requests, but persisted grant still executes under live Installation!
    const revokedBinding = invoke(bin, { action: "request", store_dir: store, revoke_binding: true });
    assert.equal(revokedBinding.cause, "revoked");

    // Installation revocation blocks execution start
    const revokedInst = invoke(bin, { action: "execute", store_dir: store, digest, revoke_installation: true });
    assert.equal(revokedInst.ok, false);
    assert.equal(revokedInst.error, "revoked");

    // Live Installation executes with lease renewal, chained receipt, and execution evidence
    const done = invoke(bin, {
      action: "execute",
      store_dir: store,
      digest,
      now: 100,
      renew_at: 105,
    });
    assert.equal(done.ok, true);
    assert.equal(done.status, "completed");
    assert.equal(done.entry.fence, 2); // start fence=1, renew fence=2
    assert.equal(done.document.body, "after");
    assert.equal(done.document.applications, 1);
    assert.equal(done.receipt.proposalDigest, digest);
    assert.equal(done.receipt.output, "after");
    assert.equal(done.receipt.sequence, 1);
    assert.equal(Object.hasOwn(done.receipt, "state"), false);
    assert.equal(done.chain_valid, true);
    assert.equal(done.evidence_count, 1);

    // Second proposal in same store verifies multi-link receipt hash chain + tampered anchor rejection
    const second = seedViaHostBinding(bin, store, {
      commandKey: "twice",
      body: "after-2",
      preconditions: "after",
      proposalId: "p-2",
      grantId: "grant-2",
      expectedApplications: 1,
    });
    const done2 = invoke(bin, {
      action: "execute",
      store_dir: store,
      digest: second.digest,
      grant_id: "grant-2",
      attempt_id: "attempt-2",
      receipt_id: "receipt-2",
      evidence_id: "ev-2",
      invocation_id: "inv-2",
      now: 100,
    });
    assert.equal(done2.status, "completed");
    assert.equal(done2.document.applications, 2);
    assert.equal(done2.receipt.sequence, 2);
    assert.equal(done2.receipt.prevReceiptDigest, done.receipt.receiptDigest);

    const inspected = invoke(bin, { action: "inspect", store_dir: store });
    assert.equal(inspected.entries.length, 2);
    assert.equal(inspected.receipts.length, 2);
    assert.equal(inspected.evidence.length, 2);
    assert.equal(inspected.chain_valid, true);
    assert.equal(inspected.tampered_anchor_valid, false);
  }

  // 2. Reviewed conformance traces from tests/conformance/v1/control-recovery.json
  const evidence = JSON.parse(readFileSync(join(repoRoot, "tests/conformance/v1/control-recovery.json"), "utf8"));
  assert.equal(evidence.version, 1);
  assert.ok(evidence.cases.length > 0);
  for (const trace of evidence.cases) {
    const store = join(root, `trace-${trace.id}`);
    const { digest } = seedViaHostBinding(bin, store);
    const initial = invoke(bin, {
      action: "execute",
      store_dir: store,
      digest,
      lose_response: trace.loseEffectResponse,
    });
    assert.equal(initial.status, trace.initial, trace.id);
    const replay = invoke(bin, { action: "execute", store_dir: store, digest });
    assert.equal(replay.status, trace.replay, trace.id);
    const recovered = invoke(bin, { action: "recover", store_dir: store, digest, now: 151, owner: "recovery" });
    assert.equal(recovered.status, trace.afterLeaseExpiry, trace.id);
    assert.equal(recovered.document.applications, trace.applyCalls, trace.id);
  }

  // 3. Real OS SIGKILL recovery at attempt, effect, and receipt crash points
  for (const crash of ["attempt", "effect", "receipt"]) {
    const store = join(root, `crash-${crash}`);
    const { digest } = seedViaHostBinding(bin, store);
    const child = spawnSync(bin, [], {
      input: JSON.stringify({ action: "execute", store_dir: store, digest, crash }),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(child.signal, "SIGKILL", `expected SIGKILL for crash=${crash}, stderr=${child.stderr}`);

    const beforeInspect = invoke(bin, { action: "inspect", store_dir: store });
    const beforeRow = beforeInspect.entries[0];
    const replay = invoke(bin, { action: "execute", store_dir: store, digest });
    assert.equal(replay.status, crash === "receipt" ? "completed" : "uncertain");
    assert.deepEqual(replay.entry, beforeRow);

    // Refuses recovery while lease is live
    const early = invoke(bin, { action: "recover", store_dir: store, digest, now: 120, owner: "recovery" });
    assert.equal(early.permit, false);

    // External writer mutates document body independently; recovery MUST rely only on effect ledger
    const changed = crash === "attempt" ? "after" : "unrelated";
    invoke(bin, { action: "mutate_doc", store_dir: store, body: changed });

    const final = invoke(bin, { action: "recover", store_dir: store, digest, now: 151, owner: "recovery" });
    assert.equal(final.status, crash === "attempt" ? "not-applied" : "completed");
    if (crash !== "attempt") assert.equal(final.entry.output, "after");
    assert.equal(final.document.body, changed);
    assert.equal(final.document.applications, crash === "attempt" ? 0 : 1);

    // Replay after recovery returns exact same terminal state and receipt
    const again = invoke(bin, { action: "execute", store_dir: store, digest });
    assert.deepEqual(again.entry, final.entry);
    assert.deepEqual(again.receipt, final.receipt);

    if (crash === "attempt") {
      assert.equal(final.receipt, null);
      // Permanent not-applied tombstone fences delayed caller envelopes
      const fenced = invoke(bin, { action: "request", store_dir: store });
      assert.equal(fenced.cause, "idempotency-fenced");
    } else {
      assert.equal(final.receipt.proposalDigest, beforeRow.proposalDigest);
      assert.equal(final.receipt.output, "after");
      assert.equal(final.receipt.attemptId, beforeRow.attemptId);
      assert.equal(Object.hasOwn(final.receipt, "state"), false);
      assert.equal(final.chain_valid, true);
      assert.ok(final.evidence_count >= 1);
    }
  }

  // 4. Post-start authority-root revocation before apply settles not-applied without running effect
  {
    const store = join(root, "post-start-revoke");
    const { digest } = seedViaHostBinding(bin, store);
    const started = invoke(bin, { action: "start", store_dir: store, digest, now: 100 });
    assert.equal(started.permit, true);
    const revokedApply = invoke(bin, {
      action: "apply_stale",
      store_dir: store,
      digest,
      owner: "worker",
      fence: started.entry.fence,
      now: 101,
      active_root: false,
    });
    assert.equal(revokedApply.permit, false);
    assert.equal(revokedApply.status, "not-applied");
    assert.equal(revokedApply.document.applications, 0);
    const fenced = invoke(bin, { action: "request", store_dir: store });
    assert.equal(fenced.cause, "idempotency-fenced");
  }

  // 5. Stale worker fencing (CAS failure + before_apply fence rejection -> 0 duplicates)
  {
    const store = join(root, "stale-worker");
    const { digest } = seedViaHostBinding(bin, store);
    const started = invoke(bin, { action: "start", store_dir: store, digest, now: 100, owner: "worker-1" });
    assert.equal(started.permit, true);
    assert.equal(started.entry.fence, 1);

    const recovered = invoke(bin, { action: "recover", store_dir: store, digest, now: 151, owner: "recovery" });
    assert.equal(recovered.status, "not-applied");
    assert.equal(recovered.entry.fence, 2);

    const casStale = invoke(bin, {
      action: "cas_stale",
      store_dir: store,
      digest,
      expected_revision: started.entry.revision,
    });
    assert.equal(casStale.permit, false);

    const staleApply = invoke(bin, {
      action: "apply_stale",
      store_dir: store,
      digest,
      owner: "worker-1",
      fence: started.entry.fence,
      now: 101,
    });
    assert.equal(staleApply.permit, false);
    assert.equal(staleApply.document.applications, 0);
    assert.equal(staleApply.entry.fence, 2);
  }

  // 6. Live multi-process concurrent execute race -> OS flock + CAS ensures exactly 1 apply, 0 duplicates
  {
    const store = join(root, "concurrent-workers");
    const { digest } = seedViaHostBinding(bin, store);
    const [w1, w2] = await Promise.all([
      invokeAsync(bin, {
        action: "execute",
        store_dir: store,
        digest,
        owner: "worker-a",
        attempt_id: "attempt-a",
        receipt_id: "receipt-a",
        evidence_id: "ev-a",
        invocation_id: "inv-a",
        now: 100,
      }),
      invokeAsync(bin, {
        action: "execute",
        store_dir: store,
        digest,
        owner: "worker-b",
        attempt_id: "attempt-b",
        receipt_id: "receipt-b",
        evidence_id: "ev-b",
        invocation_id: "inv-b",
        now: 100,
      }),
    ]);
    assert.equal(w1.signal, null);
    assert.equal(w2.signal, null);
    assert.equal(w1.data.ok, true);
    assert.equal(w2.data.ok, true);
    const permits = [w1.data.permit, w2.data.permit].filter(Boolean).length;
    assert.equal(permits, 1, "exactly one concurrent worker may execute the attempt");
    const inspected = invoke(bin, { action: "inspect", store_dir: store });
    assert.equal(inspected.document.applications, 1);
    assert.equal(inspected.document.body, "after");
    assert.equal(inspected.entries[0].phase, "completed");
    assert.equal(inspected.receipts.length, 1);
    assert.equal(inspected.chain_valid, true);
  }

  console.log(
    `Blood native durable Control passed HostBinding requests, ${evidence.cases.length} reviewed traces, ` +
    `3 SIGKILL recoveries, post-start revocation, stale-worker fencing, concurrent race, receipt chain and evidence`
  );
}

const root = mkdtempSync(join(tmpdir(), "boundary-blood-control-native-"));
try {
  await run(root);
} finally {
  rmSync(root, { recursive: true, force: true });
}

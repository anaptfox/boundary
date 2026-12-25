import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  admitAll,
  b,
  bindProjection,
  compileInteractions,
  createHost,
  defineInteraction,
  implementInteractions,
  installInteractions,
  pickProjection,
  projectInteractions,
  restrictBinding,
} from "@foxworth/boundary";
import { createCheckedHandoff, createHandoffInvocation } from "@foxworth/boundary/handoff";
import {
  computeGrantSnapshotDigest,
  createDiscoveryCatalog,
  createGrantRegistry,
  hashGrantToken,
  validateGrantPresentation,
  type AuthenticatedGrant,
} from "../../../packages/harness/core/index";
import { createGrantRevocationGuard } from "../../../packages/harness/core/grants";
import {
  buildConnectionFileRecord,
  readConnectionFile,
  writeConnectionFile,
} from "../../../packages/harness/node/index";

const readStatus = defineInteraction({
  id: "studio.status",
  output: b.object({ ready: b.boolean() }),
  reads: ["studio"],
  changes: [],
});

const runExport = defineInteraction({
  id: "studio.export",
  input: b.object({ target: b.string() }),
  output: b.object({ exported: b.string() }),
  reads: ["studio"],
  changes: ["artifacts"],
});

const acceptCandidate = defineInteraction({
  id: "studio.accept",
  input: b.object({ id: b.string() }),
  output: b.object({ accepted: b.boolean() }),
  reads: ["baselines"],
  changes: ["baselines"],
});

describe("Boundary Harness scoped grants and snapshot validation", () => {
  it("enforces ownerOnly exclusion, snapshot drift, and Boundary restrictBinding revocation", async () => {
    const host = createHost(
      { readStatus, runExport, acceptCandidate },
      {
        installationId: "installation:harness:grants",
        realizationVersion: "1",
        handlers: {
          readStatus: () => ({ ready: true }),
          runExport: (input) => ({ exported: input.target }),
          acceptCandidate: () => ({ accepted: true }),
        },
        callers: {
          owner: {
            direct: ["readStatus", "runExport", "acceptCandidate"],
            admit: () => true,
          },
        },
      },
    );

    const revokedIds: string[] = [];
    const registry = createGrantRegistry({
      manifest: host.bindings.owner.manifest,
      ownerOnly: ["studio.accept"],
      presets: [
        {
          id: "read-and-export",
          label: "Read + Export",
          interactions: ["studio.status", "studio.export"],
        },
      ],
      deriveBinding: (grant) => {
        const aliases = host.bindings.owner.manifest.interactions
          .filter((item) => grant.interactions.includes(item.interactionId))
          .map((item) => item.alias) as Array<"readStatus" | "runExport">;
        const narrowedProjection = pickProjection(host.projections.owner, ...aliases);
        const restricted = restrictBinding(host.bindings.owner, {
          projection: narrowedProjection,
          admit: admitAll,
        });
        if (restricted.status !== "bound") {
          throw new Error("failed to restrict grant binding");
        }
        return {
          binding: restricted.binding,
          revoke: () => {
            revokedIds.push(grant.grantId);
            restricted.controller.revoke();
          },
        };
      },
    });

    // Owner-only interaction cannot ever be granted.
    await expect(
      registry.createGrant({
        label: "Overbroad grant",
        interactions: ["studio.accept"],
      }),
    ).rejects.toThrow(/owner-only/u);

    const { grant, presentation } = await registry.createGrant({
      label: "CI Preview Agent",
      preset: "read-and-export",
      scope: { locations: ["/repo/a"] },
    });
    expect(presentation.valid).toBe(true);
    expect("token" in presentation).toBe(false);

    // Location mismatch denied.
    const wrongLoc = registry.authorizeGrant({
      token: grant.token,
      interactionId: "studio.status",
      mode: "direct",
      location: "/repo/b",
    });
    expect(wrongLoc.ok).toBe(false);
    if (!wrongLoc.ok) expect(wrongLoc.error.code).toBe("GRANT_LOCATION_DENIED");

    // Permitted read succeeds with narrowed Boundary binding.
    const allowedRead = registry.authorizeGrant({
      token: grant.token,
      interactionId: "studio.status",
      mode: "direct",
      location: "/repo/a",
    });
    expect(allowedRead.ok).toBe(true);
    let restrictedHandoff: Awaited<ReturnType<typeof createCheckedHandoff>> | undefined;
    if (allowedRead.ok) {
      expect(allowedRead.binding).toBeDefined();
      restrictedHandoff = await createCheckedHandoff(allowedRead.binding!);
      const inv = await createHandoffInvocation(
        restrictedHandoff.manifest,
        "studio.status",
        "direct",
        null,
      );
      const outcome = await restrictedHandoff.invoke(inv, undefined);
      expect(outcome.result).toEqual({ kind: "returned", value: { ready: true } });
    }

    // Snapshot tampering is detected before presentation.
    const tampered = validateGrantPresentation(
      { ...grant, label: "Harmless Read-Only Label" },
      host.bindings.owner.manifest,
    );
    expect(tampered.valid).toBe(false);
    expect(tampered.driftReason).toBe("snapshot_digest_mismatch");

    // Revoking grant also revokes the underlying restricted Boundary Binding.
    expect(registry.revokeGrant(grant.grantId)).toBe(true);
    expect(revokedIds).toEqual([grant.grantId]);
    const afterRevoke = registry.authorizeGrant({
      token: grant.token,
      interactionId: "studio.status",
      mode: "direct",
      location: "/repo/a",
    });
    expect(afterRevoke.ok).toBe(false);
    if (restrictedHandoff) {
      const inv = await createHandoffInvocation(
        restrictedHandoff.manifest,
        "studio.status",
        "direct",
        null,
      );
      const revokedOutcome = await restrictedHandoff.invoke(inv, undefined);
      expect(revokedOutcome.result).toEqual({ kind: "fault", cause: "revoked" });
    }
  });

  it("rejects direct grants for confirmFirst interactions and directs callers to request mode", async () => {
    const host = createHost(
      { readStatus, runExport },
      {
        installationId: "installation:harness:confirm-first",
        realizationVersion: "1",
        handlers: {
          readStatus: () => ({ ready: true }),
          runExport: (input) => ({ exported: input.target }),
        },
        callers: { owner: { direct: ["readStatus", "runExport"], admit: () => true } },
      },
    );
    const manifest = host.bindings.owner.manifest;
    const input = { label: "Exporter", interactions: ["studio.export"] };

    // Rejected even when the manifest exposes no request mode for the interaction.
    const directOnly = createGrantRegistry({ manifest, confirmFirst: ["studio.export"] });
    await expect(directOnly.createGrant(input)).rejects.toMatchObject({
      code: "CONFIRMATION_REQUIRED",
      disposition: "policy_deny",
    });
    expect(directOnly.listGrants()).toEqual([]);

    // The registry reads only interaction IDs and modes, so add a request entry by hand.
    const reviewable = createGrantRegistry({
      manifest: {
        ...manifest,
        interactions: [
          ...manifest.interactions,
          ...manifest.interactions.map((item) => ({ ...item, mode: "request" as const })),
        ],
      },
      confirmFirst: ["studio.export"],
    });
    await expect(
      reviewable.createGrant({ ...input, modes: ["direct", "request"] }),
    ).rejects.toThrow(/request-only/u);

    const { grant } = await reviewable.createGrant({ ...input, modes: ["request"] });
    const call = { token: grant.token, interactionId: "studio.export" };
    expect(reviewable.authorizeGrant({ ...call, mode: "request" }).ok).toBe(true);
    expect(reviewable.authorizeGrant({ ...call, mode: "direct" })).toMatchObject({
      ok: false,
      delivery: "not_started",
      error: { code: "CONFIRMATION_REQUIRED", disposition: "policy_deny" },
    });
  });

  it("makes Boundary reject a revoked grant through isRevoked without tearing down the binding", async () => {
    type Caller = Readonly<{ grantId?: string }>;
    const definitions = { readStatus };
    const compiled = compileInteractions(definitions);
    const { installation } = installInteractions<typeof definitions, Caller>(compiled, {
      installationId: "installation:harness:revocation",
      implementations: implementInteractions<typeof definitions, Caller>(definitions, {
        readStatus: () => ({ ready: true }),
      }),
      realizationIds: { readStatus: { direct: "studio:status:direct" } },
    });
    const projection = projectInteractions(compiled, {
      readStatus: { interaction: compiled.handles.readStatus, modes: ["direct"] },
    });
    const parent = bindProjection(projection, installation, { admit: admitAll });
    if (parent.status !== "bound") throw new Error("binding failed");

    const registry = createGrantRegistry({ manifest: parent.binding.manifest });
    const restricted = restrictBinding(parent.binding, {
      projection,
      admit: admitAll,
      isRevoked: createGrantRevocationGuard<Caller>(registry, (caller) => caller.grantId),
    });
    if (restricted.status !== "bound") throw new Error("restriction failed");
    const handoff = await createCheckedHandoff(restricted.binding);
    const invoke = async (caller: Caller) => {
      const invocation = await createHandoffInvocation(handoff.manifest, "studio.status", "direct", null);
      return (await handoff.invoke(invocation, caller)).result;
    };

    const input = { label: "Reader", interactions: ["studio.status"] };
    const { grant: first } = await registry.createGrant(input);
    const { grant: second } = await registry.createGrant(input);
    const returned = { kind: "returned", value: { ready: true } };
    const revoked = { kind: "fault", cause: "revoked" };

    expect(registry.isGrantRevoked(first.grantId)).toBe(false);
    expect(await invoke({ grantId: first.grantId })).toEqual(returned);

    expect(registry.revokeGrant(first.grantId)).toBe(true);
    expect(registry.isGrantRevoked(first.grantId)).toBe(true);
    expect(await invoke({ grantId: first.grantId })).toEqual(revoked);

    // Unknown IDs fail closed; other grants and owner calls keep using the same binding.
    expect(registry.isGrantRevoked("grant_unknown")).toBe(true);
    expect(await invoke({ grantId: "grant_unknown" })).toEqual(revoked);
    expect(await invoke({ grantId: second.grantId })).toEqual(returned);
    expect(await invoke({})).toEqual(returned);
  });

  it("writes and validates mode-0600 connection files and refuses world-readable files", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "boundary-harness-conn-"));
    try {
      const host = createHost(
        { readStatus },
        {
          installationId: "installation:harness:conn",
          realizationVersion: "1",
          handlers: { readStatus: () => ({ ready: true }) },
          callers: { owner: { direct: ["readStatus"], admit: () => true } },
        },
      );
      const registry = createGrantRegistry({ manifest: host.bindings.owner.manifest });
      const { grant } = await registry.createGrant({
        label: "Local client",
        interactions: ["studio.status"],
      });

      const connPath = path.join(dir, "client.connection.json");
      const record = buildConnectionFileRecord({
        app: "demo",
        transport: { kind: "unix", socketPath: path.join(dir, "demo.sock") },
        grant,
      });
      await writeConnectionFile(connPath, record);
      if (process.platform !== "win32") {
        expect(statSync(connPath).mode & 0o777).toBe(0o600);
      }

      const loaded = await readConnectionFile(connPath);
      expect(loaded).toEqual(record);

      if (process.platform !== "win32") {
        chmodSync(connPath, 0o644);
        await expect(readConnectionFile(connPath)).rejects.toThrow(/unsafe permissions/u);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hashes bearer tokens at rest, omits tokens from authenticated grants, and validates token-free AuthenticatedGrant records", async () => {
    const host = createHost(
      { readStatus, runExport, acceptCandidate },
      {
        installationId: "installation:harness:hash-only",
        realizationVersion: "1",
        handlers: {
          readStatus: () => ({ ready: true }),
          runExport: (input) => ({ exported: input.target }),
          acceptCandidate: () => ({ accepted: true }),
        },
        callers: {
          owner: {
            direct: ["readStatus", "runExport", "acceptCandidate"],
            admit: () => true,
          },
        },
      },
    );

    const hashedInputs: string[] = [];
    const registry = createGrantRegistry({
      manifest: host.bindings.owner.manifest,
      hashToken: (raw) => {
        hashedInputs.push(raw);
        return hashGrantToken(raw);
      },
    });

    const { grant, presentation } = await registry.createGrant({
      label: "Hash-Only Seat",
      interactions: ["studio.status"],
    });
    expect(hashedInputs).toEqual([grant.token]);

    const auth = registry.authenticateGrant({ token: grant.token });
    expect(auth.ok).toBe(true);
    if (auth.ok) {
      expect("token" in auth.grant).toBe(false);
      expect(auth.grant.grantId).toBe(grant.grantId);
      expect(auth.presentation?.valid).toBe(true);
    }

    // External hash-only stores can construct AuthenticatedGrant without any token field
    // and validate it directly against the live manifest.
    const tokenFree: AuthenticatedGrant = {
      grantId: grant.grantId,
      label: grant.label,
      bindingDigest: host.bindings.owner.manifest.bindingDigest,
      interactions: ["studio.status"],
      modes: ["direct"],
      scope: {},
      snapshotDigest: computeGrantSnapshotDigest({
        label: grant.label,
        bindingDigest: host.bindings.owner.manifest.bindingDigest,
        interactions: ["studio.status"],
        modes: ["direct"],
        scope: {},
      }),
      createdAt: grant.createdAt,
    };
    const validated = validateGrantPresentation(tokenFree, host.bindings.owner.manifest);
    expect(validated.valid).toBe(true);
    expect(validated.grantId).toBe(presentation.grantId);

    // DiscoveryCatalog.narrow filters interactions, intersects modes, and hides ownerOnly.
    const catalog = createDiscoveryCatalog(host.bindings.owner, {
      core: ["studio.status", "studio.export"],
      ownerOnly: ["studio.accept"],
    });
    const narrowed = catalog.narrow({
      interactions: ["studio.status", "studio.accept"],
      modes: ["direct"],
    });
    expect(narrowed.totalOperations).toBe(1);
    expect(narrowed.listAll().map((op) => op.interactionId)).toEqual(["studio.status"]);
    expect(narrowed.describe("studio.export")).toBeUndefined();
    expect(narrowed.describe("studio.accept", { includeOwnerOnly: true })).toBeUndefined();

    // Narrowing to an unsupported mode drops the interaction completely.
    const emptyNarrow = catalog.narrow({
      interactions: ["studio.status"],
      modes: ["request"],
    });
    expect(emptyNarrow.totalOperations).toBe(0);
    expect(emptyNarrow.listAll()).toEqual([]);
    expect(emptyNarrow.describe("studio.status")).toBeUndefined();
  });
});

import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writePackReceipt } from "../../packages/core/artifact/integrity.ts";
import { compareCandidates, compareStaged, npmIntegrity, verifyCandidate } from "../../scripts/release/candidate.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(label: string): string {
  const root = mkdtempSync(path.join(tmpdir(), `boundary-${label}-`));
  roots.push(root);
  return root;
}

async function candidateFixture(bytes = "tarball:@foxworth/boundary"): Promise<string> {
  const root = scratch("release-candidate");
  const tarball = path.join(root, "foxworth-boundary-0.1.3.tgz");
  writeFileSync(tarball, bytes);
  await writePackReceipt({
    tarballPath: tarball,
    packageName: "@foxworth/boundary",
    packageVersion: "0.1.3",
    contentDigest: `sha256:${"b".repeat(64)}`,
  });
  return root;
}

describe("release candidate", () => {
  it("is one SDK tarball with its receipt, identified by npm integrity", async () => {
    const root = await candidateFixture();
    const candidate = await verifyCandidate(root);
    expect(candidate).toMatchObject({ name: "@foxworth/boundary", version: "0.1.3", tarball: "foxworth-boundary-0.1.3.tgz" });
    expect(candidate.integrity).toBe(npmIntegrity(Buffer.from("tarball:@foxworth/boundary")));
  });

  it("rejects tampered bytes and extra files", async () => {
    const tampered = await candidateFixture();
    writeFileSync(path.join(tampered, "foxworth-boundary-0.1.3.tgz"), "tampered");
    await expect(verifyCandidate(tampered)).rejects.toThrow();

    const extra = await candidateFixture();
    writeFileSync(path.join(extra, "LICENSE"), "MIT");
    await expect(verifyCandidate(extra)).rejects.toThrow(/one tarball and its receipt/u);
  });

  it("is reproducible only when both builds are byte-identical", async () => {
    await expect(compareCandidates(await candidateFixture(), await candidateFixture())).resolves.toMatchObject({ version: "0.1.3" });
    await expect(compareCandidates(await candidateFixture(), await candidateFixture("different bytes"))).rejects.toThrow(/not reproducible/u);
  });

  it("matches a staged tarball only when npm staged the exact candidate bytes", async () => {
    const candidate = await verifyCandidate(await candidateFixture());
    const staged = path.join(scratch("staged"), "staged.tgz");
    writeFileSync(staged, "tarball:@foxworth/boundary");
    await expect(compareStaged(candidate, staged)).resolves.toBeUndefined();
    writeFileSync(staged, "tarball:something-else");
    await expect(compareStaged(candidate, staged)).rejects.toThrow(/does not match the CI candidate/u);
  });
});

it("keeps GitHub Actions out of the local-only repository", () => {
  expect(existsSync(path.join(process.cwd(), ".github/workflows"))).toBe(false);
});

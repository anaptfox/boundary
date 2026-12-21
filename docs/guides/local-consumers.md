---
title: "Use Boundary locally"
description: "Install a packed Boundary snapshot in another project, verify it, and bundle it correctly."
---

# Use Boundary locally

External projects consume the generated npm package. Boundary's own workspace
examples use source for development; a sibling project should use a packed
snapshot to exercise the same exports, JavaScript, declarations, and assets
that publishing will deliver.

From this checkout, using its pinned Node and pnpm versions:

```console
just pack
```

This builds `dist/boundary/` and prints the tarball path, adjacent receipt,
tarball SHA-256, and content digest. Record those identities, the source commit,
and whether the worktree is dirty. A dirty snapshot includes uncommitted work;
its commit alone does not identify its contents. Keep one build or packing
invocation active per checkout.

Copy the tarball and receipt into the consuming project's own vendor directory.
Replace `<VERSION>` and `<SHA256_HEX>` below with the reported package version
and the full tarball SHA-256 without its `sha256:` prefix. Run these commands
from the consumer, substituting the actual Boundary checkout path:

```console
mkdir -p vendor/boundary/<SHA256_HEX>
cp /path/to/boundary/dist/boundary/foxworth-boundary-<VERSION>.tgz vendor/boundary/<SHA256_HEX>/
cp /path/to/boundary/dist/boundary/foxworth-boundary-<VERSION>.tgz.receipt.json vendor/boundary/<SHA256_HEX>/
pnpm add "file:vendor/boundary/<SHA256_HEX>/foxworth-boundary-<VERSION>.tgz"
```

Use the consumer's existing package manager (`npm install` accepts the same
file specifier). Contracts authored with `b.*` or `portableSchema` need zero
optional peers. Install optional peers only for the subpaths you import, using
the ranges in the generated package manifest:

| Import | Runtime peer |
| --- | --- |
| `/program/zod` | `zod` |
| `/react` | `react` |
| `/frameworks/hono`, `/frameworks/trpc`, `/frameworks/vite` | `hono`, `@trpc/server`, `vite`, respectively |
| `/electron`, `/electron/ipc` | `electron` |

Migrate TypeScript MCP imports to `@foxworth/harness/mcp` and Automerge
snapshot reads to `@foxworth/float/automerge` before upgrading. For Yjs,
use an application-owned snapshot helper.
Keep the previous snapshot for any consumer still importing a retired path.

TypeScript component hosts now import from `@foxworth/sigil-component`.
Install its matching Jco peer and preserve the worker assets in that package.
Use one Boundary instance across the host and component adapter.

Keep each vendored digest directory unchanged. Refresh by packing again,
copying the new snapshot, and installing its new relative path. Different bytes
can have the same development version; version equality does not prove freshness.
Commit the selected vendor snapshot, receipt, manifest, and lockfile together
according to the consumer's repository policy. Reinstalling then uses the
consumer's retained snapshot without depending on this checkout.

## Verify the installed snapshot

Run this in the consumer with its receipt path. It checks the archive and the
installed package's actual file set and contents, and prints the resolved
location and identities:

```sh
node --input-type=module - "vendor/boundary/<SHA256_HEX>/foxworth-boundary-<VERSION>.tgz.receipt.json" <<'NODE'
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPackReceipt, verifyContentManifest } from "@foxworth/boundary/artifact";

const packed = await verifyPackReceipt(process.argv[2], { name: "@foxworth/boundary" });
const root = path.dirname(fileURLToPath(import.meta.resolve("@foxworth/boundary/package.json")));
const content = await verifyContentManifest(root, {
  ...packed.receipt.package,
  aggregateDigest: packed.receipt.contentDigest,
});
console.log({ root, package: content.package, sha256: packed.receipt.tarball.sha256,
  contentDigest: content.aggregateDigest });
NODE
```

A mismatch means the selected installed bytes differ: update the dependency
path and lockfile, then verify again. If resolution reaches workspace source,
remove the source alias or link and install the snapshot. This checks the
ordinary Node package resolution path, including pnpm installations; it does
not inspect every bundler alias or prove application behavior. Run the
consumer's type checks, tests, build, and relevant runtime checks separately.
Report artifact verification and those checks separately; a receipt proves
integrity against supplied evidence, not publisher authenticity.

## Packing `@foxworth/boundary-telemetry` alongside `@foxworth/boundary`

`@foxworth/boundary-telemetry` (`telemetry/package.json`) is a separate pure
sibling package with zero runtime dependencies and a one-way peer dependency on
`@foxworth/boundary`. It builds and packs independently so hosts that want zero
telemetry never install it.

From this checkout, after `just pack` has built and packed `@foxworth/boundary`,
build and pack `@foxworth/boundary-telemetry` into its own staging directory and
record its tarball SHA-256 digest:

```console
pnpm --dir telemetry exec tsdown
mkdir -p dist/boundary-telemetry
pnpm --dir telemetry pack --pack-destination ../dist/boundary-telemetry
shasum -a 256 dist/boundary-telemetry/foxworth-boundary-telemetry-<VERSION>.tgz
```

Vendor both snapshots into separate digest-addressed directories in the
consuming project and install both local file specifiers together (keeping the
matching `@foxworth/boundary` peer version):

```console
mkdir -p vendor/boundary-telemetry/<TELEMETRY_SHA256_HEX>
cp /path/to/boundary/dist/boundary-telemetry/foxworth-boundary-telemetry-<VERSION>.tgz \
  vendor/boundary-telemetry/<TELEMETRY_SHA256_HEX>/
pnpm add \
  "file:vendor/boundary/<SHA256_HEX>/foxworth-boundary-<VERSION>.tgz" \
  "file:vendor/boundary-telemetry/<TELEMETRY_SHA256_HEX>/foxworth-boundary-telemetry-<VERSION>.tgz"
```

When reporting a local consumer update that includes telemetry, report each
package's evidence separately:

- installed vendor path, tarball SHA-256, and content digest for
  `@foxworth/boundary` (verified via `verifyPackReceipt` and
  `verifyContentManifest`);
- installed vendor path and tarball SHA-256 (plus content digest when a receipt
  is generated for its staged tree) for `@foxworth/boundary-telemetry`;
- source commit SHA and dirty state of this Boundary checkout; and
- the consumer's own typecheck, test, build, and runtime check results.

`@foxworth/boundary-telemetry` externalizes `@foxworth/boundary` and all of its
subpaths; keep both packages externalized in reusable libraries so module-instance
authenticity checks stay intact.

## Single-instance `peerDependencies` hygiene

Sibling packages and reusable libraries MUST declare `@foxworth/boundary` in
`peerDependencies` (not `dependencies`), keep a `devDependency` for their own
tests if needed, and externalize `@foxworth/boundary` plus every subpath
(`@foxworth/boundary/*`) from their built output.

Boundary authenticates definitions, schemas, compiled Programs, Installations,
realizations, and Bindings using module-private `WeakSet`, `WeakMap`, and
private `Symbol` registries. Bundling a second copy, resolving two separate
copies across `node_modules`, or mixing workspace source with a packed tarball
breaks single-instance identity and triggers fail-closed
`DUPLICATE_BOUNDARY_INSTANCE` rejections (distinguished diagnostically from
`FORGED_DEFINITION`, without relaxing trust).

## Bundling and publishing

Applications own one installed Boundary package and import its public subpaths.
Reusable libraries declare Boundary as a peer, use a development dependency
for their own tests, and externalize `@foxworth/boundary` plus every subpath
from their distribution. Native objects carry private module-instance identity;
mixing source and built packages or bundling a second copy can reject otherwise
valid implementations and Bindings. Keep those authenticity checks intact.

Browser applications bundle the supported `/client` and `/react` entries and
explicitly import `/react/styles.css` when needed. Node servers externalize
Boundary and retain the installed package. The generated package ships JavaScript and
declarations; consumers do not need a source alias or TypeScript transpilation
rule solely for Boundary. A mutable `dist/boundary/` directory or global link
is not the supported external local dependency.

Once published, replace the local file dependency with an explicit published
version, update the consumer lockfile, and repeat its checks. Imports and public
subpaths stay the same. The initial registry installation will be:

```console
pnpm add "@foxworth/boundary@<PUBLISHED_VERSION>"
```

Publication follows the [maintainer release runbook](../../scripts/release/README.md):
CI stages the reproducible candidate for an accepted commit, and a maintainer
releases it with 2FA after checking it matches. Local tarballs and receipts are
never staged or published. Published name/version pairs cannot be reused for different bytes.

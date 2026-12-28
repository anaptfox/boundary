---
title: "Use Boundary locally"
description: "Install a packed Boundary snapshot in another project, verify it, and bundle it correctly."
---

# Use Boundary locally

For Rust, use a [crate path](../reference/rust.md#start-here). For Blood, use a
[workspace dependency](./blood.md#use-boundary-in-your-own-workspace).

External TypeScript projects consume the generated npm package. Boundary's own workspace
examples use source for development; a sibling project should use a packed
snapshot to exercise the same exports, JavaScript, declarations, and assets
that publishing will deliver.

Start from a checkout pinned to the commit your project uses. Install `just`
and use the Node and pnpm versions pinned by Boundary. Set `BOUNDARY_COMMIT`
to the full commit SHA and run the following from your project root. Keep the
build checkout out of version control.

```console
(
  set -e
  git clone https://github.com/anaptfox/boundary.git .vendor/boundary
  cd .vendor/boundary
  git checkout --detach "${BOUNDARY_COMMIT:?Set BOUNDARY_COMMIT to the full SHA}"
  pnpm install --frozen-lockfile
  just pack
)
```

If you already have the checkout, run the install and pack commands there.
This builds `dist/boundary/` and prints the tarball path, adjacent receipt,
tarball SHA-256, and content digest. Record those identities, the source commit,
and whether the worktree is dirty. A dirty snapshot includes uncommitted work;
its commit alone does not identify its contents. Keep one build or packing
invocation active per checkout.

Copy the tarball and receipt into the consuming project's own vendor directory.
Set `VERSION` to the reported package version and `SHA256_HEX` to the full
tarball SHA-256 without its `sha256:` prefix. From the consumer root, use
the checkout path from the previous step.

```console
archive="foxworth-boundary-${VERSION:?Set VERSION}.tgz"
vendor="vendor/boundary/${SHA256_HEX:?Set SHA256_HEX}"
pack=".vendor/boundary/dist/boundary"
mkdir -p "$vendor"
cp "$pack/$archive" "$pack/$archive.receipt.json" "$vendor/"
pnpm add "file:$vendor/$archive"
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

Keep each vendored digest directory unchanged. Refresh by packing again,
copying the new snapshot, and installing its new relative path. Different bytes
can have the same development version; version equality does not prove freshness.
Commit the selected vendor snapshot, receipt, manifest, and lockfile together
according to the consumer's repository policy. Reinstalling then uses the
consumer's retained snapshot without depending on this checkout.

## Upgrading integrations

Check imports before replacing a pinned archive. Keep consumers on their
previous snapshot until they have migrated every retired package and subpath.

| Previous import | Where the integration lives now |
| --- | --- |
| `@foxworth/harness` and its subpaths | `@foxworth/boundary/harness` and the same subpaths ([migration](./harness.md#migrating-to-05)) |
| `@foxworth/boundary-telemetry` | `@foxworth/boundary/telemetry` |
| `/mcp` | [Harness MCP serving](../reference/adapters.md#typescript-mcp-serving) via `@foxworth/boundary/harness/mcp`. Browser WebMCP remains in Boundary. |
| `/automerge` | Float applications use `@foxworth/float/automerge`. Preserve the original document history and verify write preconditions. |
| `/yjs` | The application owns Yjs snapshot handling. |
| `/plugin` | [Sigil components](./plugins.md) via `@foxworth/sigil-component`. Install its matching Jco peer and preserve its worker assets. |

Use a single Boundary instance across the application and its adapters.

## Verify the installed snapshot

Run this in the consumer with `vendor` and `archive` from the install step.
It checks the archive and the installed package's actual files, then prints
the resolved path and both digests.

```sh
node --input-type=module - "$vendor/$archive.receipt.json" <<'NODE'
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

## Single-instance `peerDependencies` hygiene

Reusable libraries MUST declare `@foxworth/boundary` in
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

---
title: Changelog
description: Notable changes to Boundary across TypeScript, Rust, Blood, telemetry, adapters, and specifications.
---

# Changelog

This file records notable changes to the TypeScript, Rust and Blood implementations of Boundary.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to Semantic Versioning once `1.0.0` is released.

---

## [Unreleased]

### Added
- [Blood](./guides/blood.md) now has a native `boundary` package for local bindings, contract identity and Handoff. Run `just example-blood` for a standalone deploy or `just example-blood-interop` for the original TypeScript app with generated Blood callers. Support is experimental while Blood is in early development.

---

## [0.5.1] — not published

### Changed
- Binding the same program again reuses its validated manifest, and canonical JSON encoding does less work, in both SDKs. Admission and revocation stay local to each binding.

### Fixed
- When a host refuses to show its manifest over `@foxworth/boundary/waist`, the caller now gets a `RemoteProtocolRejection` with the host's code, such as a revoked claim. It used to be a generic `INVALID_RESPONSE`. `createProjectionClient` and `createRemoteSession` pass the rejection through, as they already did for invocations.

---

## [0.5.0] — not published

### Changed
- **Breaking:** one npm package. `@foxworth/harness` is now `@foxworth/boundary/harness`, with `/harness/node`, `/harness/mcp`, `/harness/electron` and `/harness/telemetry`. `@foxworth/boundary-telemetry` is now `@foxworth/boundary/telemetry`. Exported names are unchanged. See [Migrating to 0.5](./guides/harness.md#migrating-to-05).
- **Breaking (Rust):** one crate. `boundary-core` is now `boundary`, and the other crates are its optional modules: `boundary_reach` is `boundary::reach` behind the `reach` feature, and likewise `bus`, `mcp`, `plugin`, `telemetry` and `ffi`. The old `client` feature is `reach-client`. `cli` builds the `boundary` command. `boundary-macros` stays separate because Rust requires it; keep using it through `derive`.
- **Breaking (Rust):** the minimum Rust version is 1.98 for everything. The core crate supported 1.88.
- **Breaking (C):** the native library is `libboundary` instead of `libboundary_ffi`. The header, symbols and ABI version are unchanged.
- `@modelcontextprotocol/server` is an optional peer of `@foxworth/boundary`. Only `/harness/mcp` loads it.
- The reviewed API surface now covers Harness and Telemetry.

### Removed
- **Breaking:** 23 internal runtime exports from `@foxworth/boundary/control`: the input and output schemas behind Control's own interactions (`CONTROL_*_INPUT_SCHEMA`, `CONTROL_STATUS_ERROR_SCHEMA`, `PUBLIC_*_SCHEMA`), `controlPartOptions`, `isControlPart`, `listControl`, `pageControl`, `statusControl`, `publicGrant`, `validateControlHook`, `validateIdempotencyKey`, `validatePreconditions` and `validateRevocationKey`. Read Control state through `createControlReader` or `createControlAdmin`.
- **Breaking:** 8 internal runtime exports from `@foxworth/boundary/handoff`: `compileExposure`, `compileProjectionResolution`, `executeExposedInteraction`, `faultResult`, `invokePreparedInteraction`, `prepareExposedInteraction`, `sanitizedInternalResult` and `validatePortableValue`. Use `compileHandoffExposure` with `createHandoffDispatcher`. No exported types were removed.

---

## [0.4.0] — not published

**Range:** `af8c04a..882e31f` (67 commits; 506 files changed, 62964 insertions(+), 10259 deletions(-))

### Added

#### Host-owned requests (TS + Rust parity)
- `createHost` accepts `requests`, and each caller can list operations under `request`. A host can queue an operation for its own approval flow without Control or a hand-written digest.
- `controlDigest` is optional for `createHost` and `defineModule(...).install` requests. Boundary derives it under `boundary.host-request/v1`. The wire format is unchanged.
- Rust `RequestIdentity::for_host` derives the same digest. Both languages check `tests/conformance/v1/host-request.json`.

#### Seam Hardening & Pure Telemetry (TS + Rust Parity)
- **Zero-payload `SeamTap` & sovereign `AuditSink<Context>`** (`packages/core/host/seam-tap.ts`, `crates/boundary-core/src/lifecycle/seam.rs`): pre-frozen `SeamIdentityHeader`, synchronous zero-context `SeamTap`, live-context `AuditSink` (default `when: "all"`, opt-in `"consequential"`), WASI-preserving `MonotonicClock`, `emitSeamTap`, `dispatchAuditSink`, `tryToInvocationObservation`, and `snapshotAuditSink`.
- **Pure sibling telemetry packages** (`@foxworth/boundary-telemetry` in `telemetry/` and Rust `boundary-telemetry` in `crates/boundary-telemetry/`, MSRV 1.88, `#![forbid(unsafe_code)]`, zero runtime dependencies): bounded ring buffer with per-tier drop quarantine (`UNTRUSTED_EXTERNAL_TIER`), per-tier bounded aggregators, 3-scalar `retry-thrash` detection, completeness-bounded `analyzeBoundaryDebt`, and `isBoundaryDebtReport`.
- **Handoff structural bounds & pre-parse HTTP guard** (`packages/core/handoff/bounds.ts`, `crates/boundary-core/src/handoff/bounds.rs`): iterative stack-safe `HandoffLimits`, `guardRawWireBytes` (HTTP `413` / `PAYLOAD_TOO_LARGE` before `JSON.parse`), `guardUntrustedPayload` with `HandoffError.sanitizedPath`, and closed limit rule tokens.
- **Program seam hardening** (TS + Rust): iterative stack-safe JSON canonicalization/normalization, closed-object output compatibility enforcement, fail-closed `{input.path}` footprint placeholder validation and `:` hierarchy subsumption, exhaustive `AuthorityVerdict` diffing, and sanitized static schema-path projection.
- **Shadow footprint verifier** (`packages/core/testing/footprint-verifier.ts`): `verifyFootprint`, `createFootprintTracker`, and `createFootprintAccumulator`, treating `proposed`, `denied`, `declared-error`, and `fault` outcomes as `early-exit` while still flagging undeclared touches as `violation`.

#### Formal Waist Safety Invariants (`W4`, `W5`, `W6`, `W7`) & Receipt Chaining (TS + Rust Parity)
- **`W4` — 3-tier revocation & `FenceBound`:**
  - Stateless Host `isRevoked(context)` seam on `bindProjection`, `restrictBinding`, `rebindProjection`, and `createModuleHost` (checked pre-admit, post-admit, and synchronously pre-dispatch).
  - Control `revocationKey` pinned in `proposalDigest` with `createRevocationFence({ journal, requireActiveRoot })`, post-`createAttempt` / pre-`apply` revocation re-check, explicit read-only `reconcile` bypass, and fail-closed handling when `revocationKey` is missing under `requireActiveRoot: true`.
- **`W5` — Caller-supplied `idempotencyKey` & permanent `notAppliedFence`:**
  - Caller-supplied `idempotencyKey` (plus `contract.idempotencyKey` auto-extraction) scoped to `(requestedBy, interactionId, idempotencyKey)`, conflict detection (`CONTROL_IDEMPOTENCY_CONFLICT`), permanent `notAppliedFence` tombstones (`CONTROL_IDEMPOTENCY_FENCED`) refusing `not-applied` while an attempt lease is live, and fail-closed errors if durable journal/store methods are absent.
- **`W6` — Journal-private host-owned `preconditions`:**
  - Optional `requestMeta?: { idempotencyKey?: string; preconditions?: JsonValue }` on `mode === "request"` `HandoffInvocation` (TS + Rust), pinned in `proposalDigest`, stripped from `PublicProposal` (`W7`), and evaluated via host-owned `checkPrecondition` at both `plan` and `execute` preflight (`CONTROL_PRECONDITION_FAILED`), with legacy `baseline` equality fallback.
- **Opt-in terminal receipt hash-chaining:** `chainReceipts` stamping `sequence`, `prevReceiptDigest`, and `receiptDigest` (`boundary.control-receipt/v1`) atomically on terminal receipts + `verifyReceiptChain` covering all 6 tamper classes.

#### Transport-Neutral Handoff & `@foxworth/boundary/waist` (TS + Rust Parity)
- **Transport-neutral `RemoteProtocolRejection`** (`packages/core/handoff/remote/errors.ts`, `crates/boundary-core/src/handoff/client/rejection.rs`): options-object constructor preserving `code`, `path`, `issues?`, `certainty: "not-started"`, `isConflict`, and HTTP framing projection (`400 | 404 | 409 | 413`), plus Rust `HandoffTransportError` and `HandoffDiagnosticCode::wire_code()`.
- **`createHandoffDispatcher` & lifted `createRemoteSession`:** transport-neutral server dispatcher and client `RemoteSessionTransport` lifted into `@foxworth/boundary/client`, reducing `@foxworth/boundary/http` `createRemoteSession` to a thin HTTP wrapper.
- **Zero-dependency `@foxworth/boundary/waist` subpath** (`packages/adapters/waist/`): structural `exposeBoundaryOnWaist` and `createBoundaryWaistTransport` with outer/inner `bindingDigest` pinning, positive active-root verification hooks, and null-safe `cap` handling.

#### Developer Experience & Diagnostics (TS)
- **`realizeRequests` & `createModuleHost` Control/Telemetry seams:** batch request realization helper and `contributeRequests`, `isRevoked`, `tap`, `tapTiming`, `audit`, and `trustTier` options on `createModuleHost` (keeping Host 100% Control-free).
- **Module-private WeakMap diagnostics:** `getHostFaultDiagnostic` (Host) and `getUncertainDiagnostic` (Control) without mutating `RawInvocationOutcome`.
- **`DUPLICATE_BOUNDARY_INSTANCE` vs `FORGED_DEFINITION` diagnostics:** unified single `LOCAL_INSTANCE_ID` via `#program/internal`, read strictly on rejection paths while keeping all trust checks in module-private `WeakSet`/`WeakMap`s.

#### Specifications, Conformance Vectors & Tests
- Added normative spec [docs/spec/08-seam-facts-and-bounds.md](./spec/08-seam-facts-and-bounds.md) and updated specs `02`, `03`, `04`, `06`, [docs/concepts/guarantees.md](./concepts/guarantees.md), and guides.
- Froze 9 new cross-language v1 conformance vectors in `tests/conformance/v1/` (`handoff-bounds.json`, `authority-diff.json`, `schema-path-sanitization.json`, `seam-fact.json`, `debt-report.json`, `control-idempotency-preconditions.json`, `revocation-fence.json`, `handoff-rejection.json`, `receipt-chain.json`).
- Added full-stack E2E suite (`tests/typescript/waist-e2e-full-stack.test.ts`) covering `createModuleHost` -> `@foxworth/boundary/waist` -> `createRemoteSession` -> Control `W4`/`W5`/`W6` + receipt chaining -> `@foxworth/boundary-telemetry`.

### Changed
- Boundary, Telemetry and the Rust crates move to 0.4.0 together. Telemetry 0.4.0 needs Boundary 0.4.0. Harness 0.4.1 needs Boundary `^0.4.0`, and is otherwise the same as Harness 0.4.0.
- **Breaking:** removed the `/mcp`, `/automerge`, `/yjs` and `/plugin` subpaths. [Upgrading integrations](./guides/local-consumers.md#upgrading-integrations) lists where each one lives now.
- **Breaking (clean break):** `RemoteProtocolRejection` now takes an options object `{ code, path, issues?, httpStatus?, message? }` and extends `BoundaryErrorBase` directly instead of `AdapterError`. Client `createInvocationState` and React `describeInteractionError` updated accordingly.
- **Breaking (Rust):** Removed unused `HandoffDiagnosticCode::InvalidEnvelope` variant in favor of `InvalidInvocation`, `UnsupportedVersion`, and `InvalidRequest`.
- Split Rust `boundary-core` `control/handler.rs`, `control/stores.rs`, and `control/execution_records.rs` to stay under the 500-line production file cap.
- Moved internal diagnostic provenance helpers off public `@foxworth/boundary/program` to `#program/internal`.

### Fixed
- Fixed `installInteractions` silently dropping `direct` or `request` when a realization map entry supplied both.
- Fixed `control/kernel-request.ts` `actorId` handling.
- Fixed client `createInvocationState` and React `describeInteractionError` handling of `RemoteProtocolRejection` so 409 conflicts transition to `phase: "stale"` and `not-started` rejections are never reported as `"unknown"`.

---

## [0.3.0] — Baseline (`af8c04a`)
- Core `@foxworth/boundary` TypeScript SDK and Rust `boundary-*` workspace with Program, Host, Control, Handoff, modules, remote sessions, native Rust builder, MCP/HTTP/Electron/Cloudflare/React/CRDT adapters, and portable JSON laws.

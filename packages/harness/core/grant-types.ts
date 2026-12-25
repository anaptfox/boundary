import type { MaybePromise } from "@foxworth/boundary";
import type { HandoffExecutable } from "@foxworth/boundary/handoff";
import type {
  InteractionMode,
  JsonObject,
  ProjectionBindingManifest,
  Sha256Digest,
} from "@foxworth/boundary/program";
import type { HarnessFailureEnvelope } from "./envelopes";

export type GrantScope = Readonly<{
  locations?: readonly string[];
  resources?: readonly string[];
  metadata?: JsonObject;
}>;

export type GrantPreset = Readonly<{
  id: string;
  label: string;
  description?: string;
  interactions: readonly string[];
  modes?: readonly InteractionMode[];
}>;

/** Newly minted grant record returned once from `createGrant` with its bearer token. */
export type GrantRecord = Readonly<{
  version: 1;
  grantId: string;
  token: string;
  label: string;
  preset?: string;
  bindingDigest: Sha256Digest;
  interactions: readonly string[];
  modes: readonly InteractionMode[];
  scope: GrantScope;
  snapshotDigest: Sha256Digest;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
}>;

/**
 * Token-free grant identity attached to authenticated harness requests and
 * authorization outcomes. Both `GrantPresentation` and `GrantRecord` satisfy
 * this shape, allowing hash-only stores to authenticate without retaining
 * plaintext bearer tokens.
 */
export type AuthenticatedGrant = Readonly<{
  grantId: string;
  label: string;
  preset?: string;
  bindingDigest: Sha256Digest;
  interactions: readonly string[];
  modes: readonly InteractionMode[];
  scope: GrantScope;
  snapshotDigest: Sha256Digest;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
  valid?: boolean;
  driftReason?: string;
  version?: 1;
}>;

/** Public presentation of a grant — never includes the bearer token. */
export type GrantPresentation = Readonly<{
  grantId: string;
  label: string;
  preset?: string;
  bindingDigest: Sha256Digest;
  interactions: readonly string[];
  modes: readonly InteractionMode[];
  scope: GrantScope;
  snapshotDigest: Sha256Digest;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
  valid: boolean;
  driftReason?: string;
}>;

export type CreateGrantInput = Readonly<{
  label: string;
  preset?: string;
  interactions?: readonly string[];
  modes?: readonly InteractionMode[];
  scope?: GrantScope;
  expiresAt?: string;
  token?: string;
}>;

export type DerivedGrantBinding = Readonly<{
  binding: HandoffExecutable;
  revoke?: () => void;
}>;

export type GrantRegistryOptions = Readonly<{
  manifest: ProjectionBindingManifest;
  presets?: readonly GrantPreset[];
  /** Interactions structurally excluded from ALL grants (owner-only). */
  ownerOnly?: readonly string[];
  /**
   * @deprecated For reviewed effects select request mode and journal the Control decision.
   * Listed interactions can never be granted or authorized in `direct` mode.
   */
  confirmFirst?: readonly string[];
  /** Optional hook to derive a narrowed Boundary ProjectionBinding via `restrictBinding`. */
  deriveBinding?: (
    grant: GrantRecord,
  ) => DerivedGrantBinding | Promise<DerivedGrantBinding>;
  /** Optional token hash function used to store and compare grant tokens without plaintext at rest. */
  hashToken?: (token: string) => string;
  clock?: () => string;
}>;

export type AuthenticateGrantRequest = Readonly<{
  token: string;
  location?: string;
  requestId?: string;
}>;

export type AuthorizeGrantRequest = Readonly<{
  token: string;
  interactionId: string;
  mode: InteractionMode;
  location?: string;
  requestId?: string;
}>;

export type AuthorizeGrantResult =
  | Readonly<{
      ok: true;
      grant: AuthenticatedGrant;
      presentation?: GrantPresentation;
      binding?: HandoffExecutable;
    }>
  | HarnessFailureEnvelope;

/**
 * Minimal pluggable grant authorizer accepted by `createHarnessServer`.
 * Supports async persistent hash-only grant stores (SQLite/D1/Postgres) as well
 * as the in-memory `GrantRegistry`.
 */
export type GrantAuthorizer = Readonly<{
  authenticateGrant(request: AuthenticateGrantRequest): MaybePromise<AuthorizeGrantResult>;
  authorizeGrant(request: AuthorizeGrantRequest): MaybePromise<AuthorizeGrantResult>;
}>;

export type GrantRegistry = Readonly<{
  createGrant(
    input: CreateGrantInput,
  ): Promise<Readonly<{ grant: GrantRecord; presentation: GrantPresentation }>>;
  authenticateGrant(request: AuthenticateGrantRequest): AuthorizeGrantResult;
  authorizeGrant(request: AuthorizeGrantRequest): AuthorizeGrantResult;
  revokeGrant(grantId: string): boolean;
  /** `true` when the grant is unknown or revoked. Does not check expiry or Binding drift. */
  isGrantRevoked(grantId: string): boolean;
  getGrantPresentation(grantId: string): GrantPresentation | undefined;
  listGrants(): readonly GrantPresentation[];
}>;

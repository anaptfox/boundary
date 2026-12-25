import type { MaybePromise } from "@foxworth/boundary";
import type { HandoffExecutable } from "@foxworth/boundary/handoff";
import type { InteractionMode } from "@foxworth/boundary/program";
import { bearerTokenFrom } from "./capabilities";
import type { DiscoveryCatalogOptions } from "./discovery";
import { errorEnvelope, type HarnessFailureEnvelope } from "./envelopes";
import type { AuthenticatedGrant, GrantAuthorizer } from "./grants";

/** Authenticated owner identity carried into application and Control hooks. */
export type HarnessOwnerIdentity = Readonly<{ principal: string }>;

export type HarnessAccessRequest = Readonly<{
  request: Request;
  requestId: string;
  location?: string;
}>;

/** Who is calling and what they can use. `binding` defaults to the server's. */
export type HarnessAccess =
  | Readonly<{
      /** The only kind that can reach `ownerOnly` operations. */
      kind: "owner";
      principal: string;
      binding?: HandoffExecutable;
      discovery?: DiscoveryCatalogOptions;
      authority?: string;
    }>
  | Readonly<{
      /** A caller whose authority is exactly this Binding, less anything `ownerOnly`. */
      kind: "scoped";
      principal: string;
      binding: HandoffExecutable;
      /** Names, tags and core operations for this caller, layered over the server's. */
      discovery?: DiscoveryCatalogOptions;
      /** The session, run or pass behind this access. A call stops if it changes before dispatch. */
      authority?: string;
    }>
  | Readonly<{
      kind: "grant";
      grant: AuthenticatedGrant;
      binding?: HandoffExecutable;
      discovery?: DiscoveryCatalogOptions;
      /** Checks one operation. Return a failure to refuse it, or null to allow it. */
      authorize(operation: HarnessOperation): MaybePromise<HarnessFailureEnvelope | null>;
    }>;

export type HarnessOperation = Readonly<{ interactionId: string; mode: InteractionMode }>;

/**
 * Resolves one request to its access. Return null to decline, so the next
 * resolver can try, or a failure envelope to refuse. It runs again immediately
 * before dispatch, so it must not consume one-time credentials.
 */
export type HarnessAccessResolver = (
  request: HarnessAccessRequest,
) => MaybePromise<HarnessAccess | HarnessFailureEnvelope | null>;

/** Authenticate the owner. A null, blank or throwing result is never owner access. */
export function ownerAccess(
  authenticate: (request: Request) => MaybePromise<HarnessOwnerIdentity | null>,
): HarnessAccessResolver {
  return async ({ request }) => {
    try {
      const identity = await authenticate(request);
      return identity && { kind: "owner", principal: identity.principal };
    } catch {
      return null;
    }
  };
}

/** Treat every request as the owner. Use only where the embedding process already trusts every caller. */
export function trustedLocalAccess(principal: string): HarnessAccessResolver {
  if (!principal.trim()) throw new TypeError("trustedLocalAccess requires a non-empty principal");
  return () => ({ kind: "owner", principal });
}

/** Accept bearer tokens issued by a grant registry or store. */
export function grantAccess(grants: GrantAuthorizer): HarnessAccessResolver {
  return async ({ request, requestId, location }) => {
    const token = bearerTokenFrom(request);
    if (!token) return null;
    const authenticated = await grants.authenticateGrant({ token, location, requestId });
    if (!authenticated.ok) return authenticated;
    const { grant, binding } = authenticated;
    return {
      kind: "grant",
      grant,
      ...(binding ? { binding } : {}),
      async authorize({ interactionId, mode }) {
        const authorized = await grants.authorizeGrant({ token, interactionId, mode, location, requestId });
        if (!authorized.ok) return authorized;
        if (authorized.grant.grantId === grant.grantId &&
            authorized.grant.snapshotDigest === grant.snapshotDigest &&
            authorized.binding?.manifest.bindingDigest === binding?.manifest.bindingDigest) return null;
        return errorEnvelope({
          code: "GRANT_STALE_OR_REVOKED", disposition: "stale", retry: "refresh",
          message: "The presented grant authority changed.",
        }, { requestId, delivery: "not_started" });
      },
    };
  };
}

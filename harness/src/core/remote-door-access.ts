import { bearerTokenFrom } from "./capabilities";
import type { ObservationBus } from "./events";
import type { GrantAuthorizer } from "./grants";
import { nonempty } from "./remote-door-protocol";
import { refusal, scopeDenied } from "./remote-door-responses";
import type { HarnessRequestContext } from "./server-types";

export type RemoteAccessOptions = Readonly<{
  /**
   * Explicit owner authentication required before admitting `caller.kind === "owner"`
   * on remote routes. Omitting this denies implicit unauthenticated owner fallback.
   */
  authenticateOwner?(request: Request, info: HarnessRequestContext): boolean | Promise<boolean>;
  resolvePrincipal(info: HarnessRequestContext): string | null | Promise<string | null>;
  /** Further restricts explicit scopes after the grant's scope lists are checked. */
  authorizeScope?(info: HarnessRequestContext, scope: string): boolean | Promise<boolean>;
  /** The server's grant authorizer, used for refusal diagnostics and live stream/mutation revalidation. */
  grants?: GrantAuthorizer;
}>;

function grantRestrictions(info: HarnessRequestContext): readonly (readonly string[])[] {
  if (info.caller.kind !== "grant") return [];
  const { locations, resources } = info.caller.grant.scope;
  return [locations, resources].filter((entry): entry is readonly string[] => entry !== undefined && entry.length > 0);
}

/** Decides who may use a remote route now, and rechecks that across awaits and for the life of a stream. */
export function createRemoteAccess(options: RemoteAccessOptions) {
  async function canAccess(info: HarnessRequestContext, scope: string | undefined): Promise<boolean> {
    const restrictions = grantRestrictions(info);
    if (scope === undefined) return restrictions.length === 0 && options.authorizeScope === undefined;
    if (!nonempty(scope) || !restrictions.every((allowed) => allowed.includes(scope))) return false;
    try {
      return options.authorizeScope === undefined || (await options.authorizeScope(info, scope)) === true;
    } catch {
      return false;
    }
  }

  async function refuseAnonymous(request: Request, info: HarnessRequestContext): Promise<Response> {
    const token = bearerTokenFrom(request);
    if (token && options.grants) {
      try {
        const result = await options.grants.authenticateGrant({ token, location: info.location, requestId: info.requestId });
        if (!result.ok) {
          const { code } = result.error;
          if (code === "GRANT_INVALID" || code === "GRANT_STALE_OR_REVOKED") {
            return refusal(info.requestId, 401, code, "The presented grant is not active.", "policy_deny");
          }
          if (code === "GRANT_LOCATION_DENIED") return scopeDenied(info);
        }
      } catch {
        // Authentication remains denied when the optional diagnostic check fails.
      }
    }
    return refusal(info.requestId, 401, "UNAUTHORIZED", "The remote door requires an authenticated principal.", "policy_deny");
  }

  async function verifyLiveGrant(
    request: Request,
    info: HarnessRequestContext,
    scope: string | undefined,
    requireLiveValidation: boolean,
  ): Promise<Readonly<{ ok: true; info: HarnessRequestContext }> | Readonly<{ ok: false; response: Response }>> {
    if (info.caller.kind !== "grant") return { ok: true, info };
    if (!options.grants) {
      if (requireLiveValidation) {
        return {
          ok: false,
          response: refusal(
            info.requestId,
            403,
            "GRANT_LIVE_VALIDATION_REQUIRED",
            "Grant-backed remote writes and streams require live grant validation.",
            "policy_deny",
          ),
        };
      }
      return { ok: true, info };
    }
    const token = bearerTokenFrom(request);
    if (!token) {
      return {
        ok: false,
        response: refusal(info.requestId, 401, "UNAUTHORIZED", "The remote door requires an authenticated principal.", "policy_deny"),
      };
    }
    let result;
    try {
      result = await options.grants.authenticateGrant({
        token,
        location: scope ?? info.location,
        requestId: info.requestId,
      });
    } catch {
      return {
        ok: false,
        response: refusal(info.requestId, 401, "UNAUTHORIZED", "The remote door requires an authenticated principal.", "policy_deny"),
      };
    }
    if (!result.ok) {
      const { code } = result.error;
      if (code === "GRANT_LOCATION_DENIED") {
        return { ok: false, response: scopeDenied(info) };
      }
      return {
        ok: false,
        response: refusal(
          info.requestId,
          401,
          code === "GRANT_STALE_OR_REVOKED" || code === "GRANT_INVALID" ? code : "UNAUTHORIZED",
          "The presented grant is not active.",
          "policy_deny",
        ),
      };
    }
    if (
      result.grant.grantId !== info.caller.grant.grantId ||
      result.grant.snapshotDigest !== info.caller.grant.snapshotDigest
    ) {
      return {
        ok: false,
        response: refusal(
          info.requestId,
          401,
          "GRANT_STALE_OR_REVOKED",
          "The presented grant authority changed.",
          "policy_deny",
        ),
      };
    }
    return {
      ok: true,
      info: Object.freeze({
        ...info,
        caller: Object.freeze({ kind: "grant" as const, grant: result.grant }),
      }),
    };
  }

  async function authenticateLiveCaller(
    request: Request,
    info: HarnessRequestContext,
    scope: string | undefined,
    expectedPrincipalId?: string,
    requireLiveGrantValidation = false,
  ): Promise<Readonly<{ ok: true; info: HarnessRequestContext; principalId: string }> | Readonly<{ ok: false; response: Response }>> {
    let liveInfo = info;
    if (info.caller.kind === "anonymous") {
      return { ok: false, response: await refuseAnonymous(request, info) };
    }
    if (info.caller.kind === "scoped") {
      // The door can revalidate owners and grants only, so it cannot honor other callers safely.
      return { ok: false, response: refusal(info.requestId, 403, "REMOTE_CALLER_UNSUPPORTED", "The remote door accepts owners and grants only.", "policy_deny") };
    }
    if (info.caller.kind === "owner") {
      if (!options.authenticateOwner) {
        return {
          ok: false,
          response: refusal(info.requestId, 401, "UNAUTHORIZED", "Remote owner access requires explicit owner authentication.", "policy_deny"),
        };
      }
      let ownerAllowed = false;
      try {
        ownerAllowed = (await options.authenticateOwner(request, info)) === true;
      } catch {
        ownerAllowed = false;
      }
      if (!ownerAllowed) {
        return {
          ok: false,
          response: refusal(info.requestId, 401, "UNAUTHORIZED", "The remote door requires an authenticated principal.", "policy_deny"),
        };
      }
    } else {
      const initialGrant = await verifyLiveGrant(request, info, scope, requireLiveGrantValidation);
      if (!initialGrant.ok) return initialGrant;
      liveInfo = initialGrant.info;
    }

    let principalId: string | null;
    try {
      principalId = await options.resolvePrincipal(liveInfo);
    } catch {
      principalId = null;
    }
    if (!nonempty(principalId) || (expectedPrincipalId !== undefined && principalId !== expectedPrincipalId)) {
      return {
        ok: false,
        response: refusal(info.requestId, 401, "UNAUTHORIZED", "The remote door requires an authenticated principal.", "policy_deny"),
      };
    }
    if (scope !== undefined && !(await canAccess(liveInfo, scope))) {
      return { ok: false, response: scopeDenied(liveInfo) };
    }
    // Revalidate live credentials after asynchronous principal/scope checks so revocation mid-check cannot slip through.
    if (liveInfo.caller.kind === "grant") {
      const finalGrant = await verifyLiveGrant(request, liveInfo, scope, requireLiveGrantValidation);
      if (!finalGrant.ok) return finalGrant;
      liveInfo = finalGrant.info;
    } else if (requireLiveGrantValidation && options.authenticateOwner) {
      let ownerStillAllowed = false;
      try {
        ownerStillAllowed = (await options.authenticateOwner(request, liveInfo)) === true;
      } catch {
        ownerStillAllowed = false;
      }
      if (!ownerStillAllowed) {
        return {
          ok: false,
          response: refusal(info.requestId, 401, "UNAUTHORIZED", "The remote door requires an authenticated principal.", "policy_deny"),
        };
      }
    }
    return { ok: true, info: liveInfo, principalId };
  }

  function createCheckedSseResponse(
    observations: ObservationBus,
    request: Request,
    info: HarnessRequestContext,
    scope: string | undefined,
    sinceCursor: string | null,
    principalId: string,
  ): Response {
    const streamAbort = new AbortController();
    const onRequestAbort = () => streamAbort.abort();
    if (request.signal.aborted) {
      streamAbort.abort();
    } else {
      request.signal.addEventListener("abort", onRequestAbort, { once: true });
    }
    const upstreamRequest = new Request(request.url, {
      method: "GET",
      headers: request.headers,
      signal: streamAbort.signal,
    });
    const upstream = observations.createSseResponse(upstreamRequest, { location: scope, sinceCursor });
    const upstreamBody = upstream.body;
    if (!upstreamBody) {
      request.signal.removeEventListener("abort", onRequestAbort);
      return upstream;
    }
    const reader = upstreamBody.getReader();
    const stopUpstream = () => {
      request.signal.removeEventListener("abort", onRequestAbort);
      streamAbort.abort();
      void reader.cancel().catch(() => undefined);
    };
    const checkedStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (true) {
          let next: ReadableStreamReadResult<Uint8Array>;
          try {
            next = await reader.read();
          } catch {
            stopUpstream();
            controller.close();
            return;
          }
          if (next.done) {
            stopUpstream();
            controller.close();
            return;
          }
          const live = await authenticateLiveCaller(request, info, scope, principalId, true);
          if (!live.ok) {
            stopUpstream();
            controller.close();
            return;
          }
          controller.enqueue(next.value);
          return;
        }
      },
      cancel() {
        stopUpstream();
      },
    });
    return new Response(checkedStream, {
      status: upstream.status,
      headers: upstream.headers,
    });
  }

  return { canAccess, authenticateLiveCaller, createCheckedSseResponse };
}

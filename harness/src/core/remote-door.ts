import { guardRawWireBytes, HandoffError, validateHandoffLimits, type HandoffLimits } from "@foxworth/boundary/handoff";
import {
  cloneJson,
  hashJson,
  jsonEquals,
  normalizeJson,
  type JsonObject,
  type JsonValue,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import {
  bearerTokenFrom,
  capabilitiesHeaderName,
  expectedBindingDigestHeader,
  jsonResponse,
  locationHeaderName,
  normalizeBasePath,
  statusForEnvelope,
} from "./capabilities";
import { createHarnessClient, HarnessInvocationError, type HarnessClient, type HarnessClientOptions, type HarnessInvokeOptions } from "./client";
import {
  createRequestId,
  errorEnvelope,
  okEnvelope,
  type HarnessEnvelope,
  type HarnessErrorDisposition,
  type HarnessFailureEnvelope,
} from "./envelopes";
import { createObservationBus, isLagEvent, type HarnessEvent, type HarnessLagEvent, type ObservationBus } from "./events";
import type { GrantAuthorizer } from "./grants";
import type { HarnessHealth, HarnessRequestContext } from "./server";

import { carrierFailure, isHarnessEnvelope, transportFailure } from "./transport-outcome";

export type RemoteDisplayEvent = Readonly<{
  scope: string;
  viewId: string;
  kind: "snapshot" | "delta" | "clear" | "notice";
  payload: JsonValue;
  revision?: number;
}>;

export type RemoteEventPage = Readonly<{
  epoch: string;
  revision: number;
  cursor: string;
  lagged?: HarnessLagEvent;
  events: readonly HarnessEvent[];
}>;

export type RemoteProposalInput = Readonly<{
  proposalId?: string;
  scope: string;
  action: string;
  summary: string;
  preview: JsonValue;
  allowedPrincipals: readonly string[];
  expiresAt?: string;
  revision?: number;
  metadata?: JsonObject;
}>;

export type RemoteProposal = Readonly<RemoteProposalInput & {
  proposalId: string;
  bindingDigest: Sha256Digest;
  proposalDigest: Sha256Digest;
}>;

export type RemoteProposalStatus =
  | "pending"
  | "decision-unknown"
  | "decision-recorded"
  | "revoked"
  | "expired";
export type RemoteDecision = "approve" | "reject";

export type RemoteDecisionInput = Readonly<{
  proposalDigest: Sha256Digest;
  decision: RemoteDecision;
  requestId?: string;
  reason?: string;
}>;

export type RemoteDecisionReceipt = Readonly<{
  proposalId: string;
  proposalDigest: Sha256Digest;
  decision: RemoteDecision;
  principalId: string;
  requestId: string;
  decidedAt: string;
  /** Decision record returned by the application's Control journal hook. */
  controlRecord?: JsonValue;
  /** This describes recording the decision, never whether its effect was applied. */
  delivery: "committed" | "unknown";
  reason?: string;
}>;

export type RemoteProposalInspection = Readonly<{
  proposal: RemoteProposal;
  status: RemoteProposalStatus;
  decisionReceipt?: RemoteDecisionReceipt;
  /** Application-owned Control status; Harness does not infer effect completion. */
  controlStatus?: JsonValue;
  revocationReason?: string;
}>;

export type CoarsePresenceState = "idle" | "active" | "awaiting_approval" | "busy" | "offline";
export type CoarsePresenceSnapshot = Readonly<{
  state: CoarsePresenceState;
  scope?: string;
  pendingApprovals?: number;
  activeCount?: number;
}>;

export type RemoteCaptureInput = Readonly<{
  captureId: string;
  scope: string;
  capturedAt: string;
  payload: JsonValue;
  payloadDigest?: Sha256Digest;
  expectedBindingDigest?: Sha256Digest;
  requestId?: string;
}>;

export type RemoteCapture = Readonly<RemoteCaptureInput & { payloadDigest: Sha256Digest }>;

export type RemoteCaptureReceipt = Readonly<{
  captureId: string;
  scope: string;
  payloadDigest: Sha256Digest;
  receivedAt: string;
  receiptDigest: Sha256Digest;
  result?: JsonValue;
  deduplicated: boolean;
}>;

export type RemoteDoorOptions = Readonly<{
  /** The manifest digest of the Binding mounted by the host's Harness server. */
  bindingDigest: Sha256Digest;
  /** Full mount path as seen by the server's custom route handler. Defaults to /remote. */
  basePath?: string;
  /** Supply a bus whose events are suitable for delivery to callers authorized for their locations. */
  observations?: ObservationBus;
  /**
   * Explicit owner authentication required before admitting `caller.kind === "owner"`
   * on remote routes. Omitting this denies implicit unauthenticated owner fallback.
   */
  authenticateOwner?(request: Request, info: HarnessRequestContext): boolean | Promise<boolean>;
  resolvePrincipal(info: HarnessRequestContext): string | null | Promise<string | null>;
  /** Further restricts explicit scopes after the grant's scope lists are checked. */
  authorizeScope?(info: HarnessRequestContext, scope: string): boolean | Promise<boolean>;
  /** Runs once per reserved capture ID within a scope for the lifetime of the door. */
  onCapture?(capture: RemoteCapture, info: HarnessRequestContext): JsonValue | void | Promise<JsonValue | void>;
  clock?: () => string;
  maxReplayBuffer?: number;
  /** Capture and decision bodies over `maxPayloadBytes` are refused before JSON parsing. */
  handoffLimits?: Partial<HandoffLimits>;
  /** The server's grant authorizer, used for refusal diagnostics and live stream/mutation revalidation. */
  grants?: GrantAuthorizer;
}> & (Readonly<{
  /** Record only the decision in the application's Control journal. */
  recordControlDecision(proposal: RemoteProposal, decision: RemoteDecision, info: HarnessRequestContext): JsonValue | Promise<JsonValue>;
  readControlStatus(proposal: RemoteProposal, info: HarnessRequestContext): JsonValue | undefined | Promise<JsonValue | undefined>;
  /** Read-only recovery. The host resolves an exact scoped proposal and its recorded decision. */
  recoverDecision?(id: string, scope: string, info: HarnessRequestContext):
    RecoveredDecision | undefined | Promise<RecoveredDecision | undefined>;
}> | Readonly<{
  recordControlDecision?: never;
  readControlStatus?: never;
  recoverDecision?: never;
}>);

type RecoveredDecision = Readonly<{ proposal: RemoteProposal; decisionReceipt: RemoteDecisionReceipt }>;

export type RemoteDoor = Readonly<{
  observations: ObservationBus;
  routes(request: Request, info: HarnessRequestContext): Promise<Response | null>;
  publishDisplayEvent(event: RemoteDisplayEvent): HarnessEvent;
  createProposal(input: RemoteProposalInput): RemoteProposal;
  revokeProposal(proposalId: string, reason?: string): boolean;
  setPresence(input: CoarsePresenceSnapshot): CoarsePresenceSnapshot;
}>;

type ProposalRecord = {
  proposal: RemoteProposal;
  status: "pending" | "revoked" | "expired";
  revocationReason?: string;
  decisionReceipt?: RemoteDecisionReceipt;
};

type CaptureRecord = Readonly<{ scope: string; payloadDigest: Sha256Digest }> & (
  | Readonly<{ state: "in_flight" | "unknown" }>
  | Readonly<{ state: "acknowledged"; receipt: RemoteCaptureReceipt }>
);

const presenceStates: readonly CoarsePresenceState[] = ["idle", "active", "awaiting_approval", "busy", "offline"];

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function routeId(value: unknown): value is string {
  return nonempty(value) && value !== "." && value !== "..";
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type RequestBody = Readonly<{ tooLarge: false; body: JsonObject | null }> | Readonly<{ tooLarge: true }>;

async function readBody(request: Request, limits?: Partial<HandoffLimits>): Promise<RequestBody> {
  try {
    const bytes = new Uint8Array(await request.arrayBuffer());
    guardRawWireBytes(bytes, limits);
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return { tooLarge: false, body: object(value) ? value as JsonObject : null };
  } catch (error) {
    if (error instanceof HandoffError && error.code === "PAYLOAD_TOO_LARGE") return { tooLarge: true };
    return { tooLarge: false, body: null };
  }
}

function remotePath(path?: string): string {
  const normalized = normalizeBasePath(path ?? "/remote");
  if (!normalized || new URL(`http://harness.local${normalized}`).pathname !== normalized) {
    throw new TypeError("Remote door basePath must be a non-root URL path.");
  }
  return normalized;
}

function respond<T>(envelope: HarnessEnvelope<T>, status = statusForEnvelope(envelope)): Response {
  return jsonResponse(envelope, status, { "cache-control": "no-store", "x-request-id": envelope.requestId });
}

function refusal(
  requestId: string,
  status: number,
  code: string,
  message: string,
  disposition: HarnessErrorDisposition,
  delivery: "not_started" | "unknown" = "not_started",
): Response {
  return respond(errorEnvelope({ code, message, disposition, retry: "never" }, { requestId, delivery }), status);
}

function scopeDenied(info: HarnessRequestContext): Response {
  return refusal(info.requestId, 403, "REMOTE_SCOPE_DENIED", "The caller cannot access the requested remote scope.", "policy_deny");
}

function invalidBody(requestId: string): Response {
  return refusal(requestId, 400, "REMOTE_INVALID_BODY", "The request body is invalid.", "validation");
}

function payloadTooLarge(requestId: string): Response {
  return refusal(requestId, 413, "PAYLOAD_TOO_LARGE", "The request body is too large.", "validation");
}

function grantRestrictions(info: HarnessRequestContext): readonly (readonly string[])[] {
  if (info.caller.kind !== "grant") return [];
  const { locations, resources } = info.caller.grant.scope;
  return [locations, resources].filter((entry): entry is readonly string[] => entry !== undefined && entry.length > 0);
}

function requestScope(url: URL, info: HarnessRequestContext): string | undefined {
  return url.searchParams.get("scope") ?? url.searchParams.get("location") ?? info.location;
}

function captureStorageKey(scope: string, captureId: string): string {
  return JSON.stringify([scope, captureId]);
}

/**
 * Mount through `createHarnessServer({ ..., routes: door.routes })` with the
 * host's owner authentication and grants. Proposal and capture state lasts for
 * the lifetime of this door. Host effects that must survive restart need durable ownership.
 */
export function createRemoteDoor(options: RemoteDoorOptions): RemoteDoor {
  const review = typeof options.recordControlDecision === "function";
  if (review !== (typeof options.readControlStatus === "function") || (!review && options.recoverDecision)) {
    throw new TypeError("Remote review requires both recordControlDecision and readControlStatus.");
  }
  const basePath = remotePath(options.basePath);
  const { bindingDigest } = options;
  // Invalid limits fail construction instead of surfacing later as invalid request bodies.
  const handoffLimits = validateHandoffLimits(options.handoffLimits);
  const clock = options.clock ?? (() => new Date().toISOString());
  if (options.maxReplayBuffer !== undefined && (!count(options.maxReplayBuffer) || options.maxReplayBuffer === 0)) {
    throw new TypeError("Remote replay buffer size must be a positive safe integer.");
  }
  const observations = options.observations ?? createObservationBus({ maxBuffer: options.maxReplayBuffer, clock });
  const proposals = new Map<string, ProposalRecord>();
  const captures = new Map<string, CaptureRecord>();
  const presence = new Map<string | undefined, CoarsePresenceSnapshot>();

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

  function verifyExpectedBindingDigest(request: Request, requestId: string, bodyDigest?: unknown): Response | null {
    const headerPresent = request.headers.has(expectedBindingDigestHeader);
    const headerDigest = headerPresent ? request.headers.get(expectedBindingDigestHeader)?.trim() : undefined;
    if (headerPresent && headerDigest !== bindingDigest) {
      return respond(
        errorEnvelope(
          {
            code: "BINDING_DIGEST_MISMATCH",
            disposition: "stale",
            message: "The live binding digest differs from the pinned digest.",
            retry: "refresh",
          },
          { requestId, delivery: "not_started" },
        ),
        409,
      );
    }
    if (bodyDigest !== undefined && bodyDigest !== bindingDigest) {
      return respond(
        errorEnvelope(
          {
            code: "BINDING_DIGEST_MISMATCH",
            disposition: "stale",
            message: "The live binding digest differs from the pinned digest.",
            retry: "refresh",
          },
          { requestId, delivery: "not_started" },
        ),
        409,
      );
    }
    return null;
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

  function proposalStatus(record: ProposalRecord, now?: string): RemoteProposalStatus {
    if (record.decisionReceipt) {
      return record.decisionReceipt.delivery === "committed" ? "decision-recorded" : "decision-unknown";
    }
    if (record.status === "pending" && record.proposal.expiresAt &&
        !(Date.parse(now ?? clock()) < Date.parse(record.proposal.expiresAt))) {
      record.status = "expired";
    }
    return record.status;
  }

  async function handleProposal(
    id: string,
    deciding: boolean,
    info: HarnessRequestContext,
    principalId: string,
  ): Promise<Response> {
    const { request, requestId } = info;
    const requestedScope = requestScope(new URL(request.url), info);
    if (!(await canAccess(info, requestedScope))) return scopeDenied(info);
    if (!options.readControlStatus || !options.recordControlDecision) {
      return refusal(requestId, 404, "ROUTE_NOT_FOUND", "Remote review is disabled.", "validation");
    }
    let record = proposals.get(id);
    // Recovery never inserts into the pending map or permits a second decision.
    if (!record && !deciding && requestedScope && options.recoverDecision) {
      try {
        const saved = await options.recoverDecision(id, requestedScope, info);
        if (saved) {
          const { proposal, decisionReceipt } = saved;
          if (proposal.scope !== requestedScope || proposal.proposalId !== id ||
              proposal.bindingDigest !== bindingDigest ||
              buildProposal(proposal).proposalDigest !== proposal.proposalDigest ||
              !proposal.allowedPrincipals.includes(decisionReceipt.principalId) ||
              !["approve", "reject"].includes(decisionReceipt.decision) ||
              !isDecisionReceipt(decisionReceipt, id, proposal.proposalDigest, decisionReceipt.decision)) {
            throw new Error("Uncorrelated decision");
          }
          record = { proposal, status: "pending", decisionReceipt };
        }
      } catch {
        return refusal(requestId, 503, "CONTROL_STATUS_UNAVAILABLE", "Cannot confirm the recorded decision.", "fault", "unknown");
      }
    }
    const visible =
      record !== undefined &&
      (requestedScope === undefined || record.proposal.scope === requestedScope) &&
      (await canAccess(info, record.proposal.scope));
    if (!record || !visible) return refusal(requestId, 404, "PROPOSAL_NOT_FOUND", "The proposal does not exist.", "stale");
    const { proposal } = record;
    if (!deciding) {
      let controlStatus: JsonValue | undefined;
      try {
        controlStatus = await options.readControlStatus(proposal, info);
        if (controlStatus !== undefined) controlStatus = normalizeJson(controlStatus);
      } catch {
        return refusal(
          requestId,
          503,
          "CONTROL_STATUS_UNAVAILABLE",
          "Application Control status is temporarily unavailable.",
          "fault",
        );
      }
      const checked = await authenticateLiveCaller(request, info, proposal.scope, principalId, false);
      if (!checked.ok) return checked.response;
      const value: RemoteProposalInspection = {
        proposal,
        status: proposalStatus(record),
        ...(record.decisionReceipt && { decisionReceipt: record.decisionReceipt }),
        ...(controlStatus === undefined ? {} : { controlStatus }),
        ...(record.revocationReason === undefined ? {} : { revocationReason: record.revocationReason }),
      };
      return respond(okEnvelope(value, { requestId }));
    }
    const digestMismatch = verifyExpectedBindingDigest(request, requestId);
    if (digestMismatch) return digestMismatch;
    if (!proposal.allowedPrincipals.includes(principalId)) {
      return refusal(requestId, 403, "PRINCIPAL_NOT_ALLOWED", "The principal cannot decide this proposal.", "policy_deny");
    }

    // Parse before reading status so another request cannot change it between the check and the transition.
    const parsed = await readBody(request, handoffLimits);
    if (parsed.tooLarge) return payloadTooLarge(requestId);
    const { body } = parsed;
    const idForDecision = nonempty(body?.requestId) ? body.requestId : requestId;
    const rechecked = await authenticateLiveCaller(request, { ...info, requestId: idForDecision }, proposal.scope, principalId, true);
    if (!rechecked.ok) return rechecked.response;
    const decidedAt = clock();
    const status = proposalStatus(record, decidedAt);
    if (status === "revoked") return refusal(idForDecision, 409, "PROPOSAL_REVOKED", "The proposal was revoked.", "conflict");
    if (status === "expired") return refusal(idForDecision, 409, "PROPOSAL_EXPIRED", "The proposal expired.", "conflict");
    if (status !== "pending") return refusal(idForDecision, 409, "PROPOSAL_ALREADY_DECIDED", "The proposal was already decided.", "conflict");
    if (!body || (body.decision !== "approve" && body.decision !== "reject") ||
        typeof body.proposalDigest !== "string" || (body.reason !== undefined && typeof body.reason !== "string")) {
      return invalidBody(idForDecision);
    }
    if (body.proposalDigest !== proposal.proposalDigest) {
      return refusal(idForDecision, 409, "PROPOSAL_DIGEST_MISMATCH", "The proposal digest does not match.", "conflict");
    }
    const receipt: RemoteDecisionReceipt = Object.freeze({
      proposalId: id,
      proposalDigest: proposal.proposalDigest,
      decision: body.decision,
      principalId,
      requestId: idForDecision,
      decidedAt,
      delivery: "unknown",
      ...(body.reason === undefined ? {} : { reason: body.reason }),
    });
    record.decisionReceipt = receipt;
    try {
      const controlRecord = await options.recordControlDecision(
        proposal,
        receipt.decision,
        { ...rechecked.info, requestId: idForDecision },
      );
      if (controlRecord == null) throw new Error("Missing Control decision evidence");
      const committed: RemoteDecisionReceipt = Object.freeze({
        ...receipt,
        delivery: "committed",
        controlRecord: normalizeJson(controlRecord),
      });
      record.decisionReceipt = committed;
      return respond(okEnvelope(committed, { requestId: idForDecision }));
    } catch {
      return refusal(idForDecision, 500, "PROPOSAL_DECISION_UNKNOWN", "The decision could not be confirmed in the application's Control journal.", "fault", "unknown");
    }
  }

  function captureOutcome(record: CaptureRecord, requestId: string, duplicate: boolean): Response {
    if (record.state === "acknowledged") {
      return respond(okEnvelope({ ...record.receipt, deduplicated: duplicate }, { requestId }));
    }
    if (record.state === "in_flight") {
      return refusal(requestId, 409, "CAPTURE_IN_FLIGHT", "The capture effect is in progress.", "conflict", "unknown");
    }
    return refusal(requestId, 409, "CAPTURE_OUTCOME_UNKNOWN", "The capture effect could not be confirmed.", "conflict", "unknown");
  }

  async function submitCapture(info: HarnessRequestContext, principalId: string): Promise<Response> {
    const parsed = await readBody(info.request, handoffLimits);
    if (parsed.tooLarge) return payloadTooLarge(info.requestId);
    const { body } = parsed;
    const requestId = nonempty(body?.requestId) ? body.requestId : info.requestId;
    if (!body || !routeId(body.captureId) || !nonempty(body.scope) || !nonempty(body.capturedAt) ||
        body.payload === undefined ||
        (body.payloadDigest !== undefined && typeof body.payloadDigest !== "string") ||
        (body.expectedBindingDigest !== undefined && typeof body.expectedBindingDigest !== "string")) {
      return invalidBody(requestId);
    }
    const digestMismatch = verifyExpectedBindingDigest(info.request, requestId, body.expectedBindingDigest);
    if (digestMismatch) return digestMismatch;
    const { captureId, scope, capturedAt } = body;
    const rechecked = await authenticateLiveCaller(info.request, { ...info, requestId }, scope, principalId, true);
    if (!rechecked.ok) return rechecked.response;
    let payload: JsonValue;
    let payloadDigest: Sha256Digest;
    try {
      payload = normalizeJson(body.payload);
      payloadDigest = hashJson("boundary.harness.remote-capture/v1", { captureId, scope, capturedAt, payload });
    } catch {
      return invalidBody(requestId);
    }
    if (body.payloadDigest !== undefined && body.payloadDigest !== payloadDigest) {
      return refusal(requestId, 400, "CAPTURE_DIGEST_MISMATCH", "The capture payload digest does not match.", "validation");
    }
    const key = captureStorageKey(scope, captureId);
    const existing = captures.get(key);
    if (existing) {
      return existing.payloadDigest === payloadDigest
        ? captureOutcome(existing, requestId, true)
        : refusal(requestId, 409, "CAPTURE_CONFLICT", "The capture ID is bound to different content.", "conflict");
    }

    const receivedAt = clock();
    const capture: RemoteCapture = Object.freeze({ captureId, scope, capturedAt, payload, payloadDigest, requestId });
    const identity = { scope, payloadDigest };
    captures.set(key, { ...identity, state: "in_flight" });
    let receipt: RemoteCaptureReceipt;
    try {
      const result = await options.onCapture?.(capture, { ...rechecked.info, requestId });
      const data = {
        captureId, scope, payloadDigest, receivedAt,
        ...(result === undefined ? {} : { result: normalizeJson(result) }),
      };
      receipt = Object.freeze({
        ...data,
        receiptDigest: hashJson("boundary.harness.remote-capture-receipt/v1", data),
        deduplicated: false,
      });
    } catch {
      // Preserve the reservation because the failed callback may have applied the capture.
      captures.set(key, { ...identity, state: "unknown" });
      return refusal(requestId, 500, "CAPTURE_OUTCOME_UNKNOWN", "The capture effect could not be confirmed.", "fault", "unknown");
    }
    captures.set(key, { ...identity, state: "acknowledged", receipt });
    observations.publish("capture.acknowledged", { captureId, payloadDigest, receiptDigest: receipt.receiptDigest }, { location: scope });
    return respond(okEnvelope(receipt, { requestId }));
  }

  function presenceAt(scope: string | undefined): CoarsePresenceSnapshot {
    return presence.get(scope) ?? Object.freeze({ state: "idle", ...(scope === undefined ? {} : { scope }) });
  }

  function publishDisplayEvent(event: RemoteDisplayEvent): HarnessEvent {
    if (!nonempty(event.scope) || !nonempty(event.viewId) ||
        !["snapshot", "delta", "clear", "notice"].includes(event.kind) ||
        (event.revision !== undefined && !count(event.revision))) {
      throw new TypeError("Remote display event requires a valid scope, view ID, kind, and revision.");
    }
    const { scope, viewId, kind, payload, revision } = event;
    return observations.publish(`display.${kind}`, normalizeJson({
      scope, viewId, kind, payload, ...(revision === undefined ? {} : { revision }),
    }), { location: scope });
  }

  function buildProposal(input: RemoteProposalInput): RemoteProposal {
    const proposalId = input.proposalId ?? createRequestId("proposal");
    const { scope, action, summary, expiresAt, revision } = input;
    if (!routeId(proposalId) || !nonempty(scope) || !nonempty(action) ||
        input.allowedPrincipals.length === 0 || !Array.from(input.allowedPrincipals).every(nonempty) ||
        (expiresAt !== undefined && !Number.isFinite(Date.parse(expiresAt))) ||
        (revision !== undefined && !count(revision))) {
      throw new TypeError("Remote proposal requires a valid ID, scope, action, and allowed principals.");
    }
    const preview = normalizeJson(input.preview);
    const metadata = input.metadata === undefined ? undefined : cloneJson(input.metadata);
    const allowedPrincipals = Object.freeze([...input.allowedPrincipals].sort());
    const proposalDigest = hashJson("boundary.harness.remote-proposal/v1", {
      proposalId, bindingDigest, scope, action, summary, preview, allowedPrincipals,
      revision: revision ?? null,
      expiresAt: expiresAt ?? null,
      metadata: metadata ?? null,
    });
    const proposal: RemoteProposal = Object.freeze({
      proposalId, bindingDigest, scope, action, summary, preview, allowedPrincipals, proposalDigest,
      ...(revision === undefined ? {} : { revision }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(metadata === undefined ? {} : { metadata }),
    });
    return proposal;
  }

  function createProposal(input: RemoteProposalInput): RemoteProposal {
    if (!review) throw new TypeError("Remote review is disabled.");
    const proposal = buildProposal(input);
    const { proposalId, proposalDigest, scope } = proposal;
    if (proposals.has(proposalId)) throw new TypeError("The remote proposal ID already exists.");
    proposals.set(proposalId, { proposal, status: "pending" });
    observations.publish("proposal.created", { proposalId, proposalDigest }, { location: scope });
    return proposal;
  }

  function setPresence(input: CoarsePresenceSnapshot): CoarsePresenceSnapshot {
    const { state, scope, pendingApprovals, activeCount } = input;
    if (!presenceStates.includes(state) || (scope !== undefined && !nonempty(scope)) ||
        (pendingApprovals !== undefined && !count(pendingApprovals)) || (activeCount !== undefined && !count(activeCount))) {
      throw new TypeError("Remote presence requires a valid state, scope, and counts.");
    }
    const snapshot: CoarsePresenceSnapshot = Object.freeze({
      state,
      ...(scope === undefined ? {} : { scope }),
      ...(pendingApprovals === undefined ? {} : { pendingApprovals }),
      ...(activeCount === undefined ? {} : { activeCount }),
    });
    const previous = presenceAt(scope);
    if (jsonEquals(snapshot, previous)) return previous;
    presence.set(scope, snapshot);
    observations.publish("presence.updated", snapshot, { location: scope });
    return snapshot;
  }

  return Object.freeze({
    observations,
    publishDisplayEvent,
    createProposal,
    revokeProposal(proposalId, reason) {
      const record = proposals.get(proposalId);
      if (!record || proposalStatus(record) !== "pending") return false;
      record.status = "revoked";
      record.revocationReason = reason;
      return true;
    },
    setPresence,
    async routes(request, info) {
      const url = new URL(request.url);
      if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return null;
      const auth = await authenticateLiveCaller(request, info, undefined);
      if (!auth.ok) return auth.response;
      const liveInfo = auth.info;
      const principalId = auth.principalId;
      const { requestId } = liveInfo;

      const path = url.pathname.slice(basePath.length);
      const get = request.method === "GET";
      const post = request.method === "POST";
      if (get && (path === "/events" || path === "/events/poll" || path === "/presence")) {
        const scope = requestScope(url, liveInfo);
        if (!(await canAccess(liveInfo, scope))) return scopeDenied(liveInfo);
        if (path === "/presence") return respond(okEnvelope(presenceAt(scope), { requestId }));
        const sinceCursor = request.headers.get("last-event-id") ?? url.searchParams.get("cursor");
        if (path === "/events") {
          if (liveInfo.caller.kind === "grant" && !options.grants) {
            return refusal(
              requestId,
              403,
              "GRANT_LIVE_VALIDATION_REQUIRED",
              "Grant-backed event streams require live grant validation.",
              "policy_deny",
            );
          }
          return createCheckedSseResponse(request, liveInfo, scope, sinceCursor, principalId);
        }
        const events: HarnessEvent[] = [];
        let lagged: HarnessLagEvent | undefined;
        // ObservationBus replays synchronously. A cursorless poll establishes the current baseline.
        const unsubscribe = observations.subscribe((entry) => {
          if (isLagEvent(entry)) lagged = entry;
          else events.push(entry);
        }, { sinceCursor, location: scope });
        unsubscribe();
        const value: RemoteEventPage = {
          epoch: observations.epoch,
          revision: observations.revision,
          cursor: observations.cursor,
          ...(lagged === undefined ? {} : { lagged }),
          events,
        };
        return respond(okEnvelope(value, { requestId }));
      }

      if (post && path === "/captures") return submitCapture(liveInfo, principalId);
      const match = /^\/(proposals|captures)\/([^/]+)(\/decide)?$/u.exec(path);
      const encodedId = match?.[2];
      if (encodedId) {
        let id: string;
        try {
          id = decodeURIComponent(encodedId);
        } catch {
          return refusal(requestId, 400, "REMOTE_INVALID_ID", "The remote record ID is invalid.", "validation");
        }
        const deciding = match?.[3] !== undefined;
        if (match?.[1] === "proposals" && (deciding ? post : get)) return handleProposal(id, deciding, liveInfo, principalId);
        if (match?.[1] === "captures" && get && !deciding) {
          const scope = requestScope(url, liveInfo);
          if (!(await canAccess(liveInfo, scope))) return scopeDenied(liveInfo);
          let key: string | undefined;
          if (scope !== undefined) {
            key = captureStorageKey(scope, id);
          } else {
            const matchingKeys = [...captures.entries()]
              .filter(([entryKey, entry]) => entryKey === captureStorageKey(entry.scope, id))
              .map(([entryKey]) => entryKey);
            if (matchingKeys.length === 1) key = matchingKeys[0];
          }
          const record = key === undefined ? undefined : captures.get(key);
          if (!record || !(await canAccess(liveInfo, record.scope))) {
            return refusal(requestId, 404, "CAPTURE_NOT_FOUND", "The capture ID is unknown.", "stale");
          }
          return captureOutcome(captures.get(key!) ?? record, requestId, false);
        }
      }

      return refusal(requestId, 404, "ROUTE_NOT_FOUND", "The remote door route does not exist.", "validation");
    },
  } satisfies RemoteDoor);
}

export type RemoteDoorClientOptions = HarnessClientOptions & Readonly<{ basePath?: string }>;

export type RemoteDoorRequestOptions = Readonly<{
  requestId?: string;
  location?: string;
  signal?: AbortSignal;
}>;

export type RemoteDoorScopeOptions = RemoteDoorRequestOptions & Readonly<{ scope?: string }>;
export type RemoteDoorEventOptions = RemoteDoorScopeOptions & Readonly<{ cursor?: string }>;

export type RemoteDoorClient = Readonly<{
  health(): Promise<HarnessHealth | HarnessFailureEnvelope>;
  assertBindingDigest(expectedDigest?: string): Promise<HarnessEnvelope<Readonly<{ bindingDigest: string }>>>;
  presence(options?: RemoteDoorScopeOptions): Promise<HarnessEnvelope<CoarsePresenceSnapshot>>;
  getProposal(proposalId: string, options?: RemoteDoorScopeOptions): Promise<HarnessEnvelope<RemoteProposalInspection>>;
  decideProposal(proposalId: string, input: RemoteDecisionInput, options?: RemoteDoorScopeOptions): Promise<HarnessEnvelope<RemoteDecisionReceipt>>;
  submitCapture(input: RemoteCaptureInput, options?: RemoteDoorRequestOptions): Promise<HarnessEnvelope<RemoteCaptureReceipt>>;
  getCapture(captureId: string, options?: RemoteDoorScopeOptions): Promise<HarnessEnvelope<RemoteCaptureReceipt>>;
  pollEvents(options?: RemoteDoorEventOptions): Promise<HarnessEnvelope<RemoteEventPage>>;
  /** Returns a streaming Response on success, or a failure envelope. */
  openEventStream(options?: RemoteDoorEventOptions): Promise<Response | HarnessFailureEnvelope>;
  invoke: HarnessClient["invoke"];
}>;

function isHealth(value: unknown): value is HarnessHealth {
  if (!object(value) || value.ok !== true || !nonempty(value.app) || !nonempty(value.version) ||
      !count(value.protocolVersion) || !nonempty(value.epoch) || !count(value.revision) ||
      !nonempty(value.bindingDigest) || !object(value.capabilities)) return false;
  const caps = value.capabilities;
  return typeof caps.streaming === "boolean" && typeof caps.multimodal === "boolean" &&
    typeof caps.discovery === "boolean" && typeof caps.protocol === "boolean" && typeof caps.surface === "boolean";
}

function isFailureEnvelope(value: unknown): value is HarnessFailureEnvelope {
  return isHarnessEnvelope(value) && !value.ok;
}

function isDecisionReceipt(
  value: unknown,
  expectedProposalId: string,
  expectedProposalDigest: Sha256Digest,
  expectedDecision: RemoteDecision,
): value is RemoteDecisionReceipt {
  return (
    object(value) &&
    value.proposalId === expectedProposalId &&
    value.proposalDigest === expectedProposalDigest &&
    value.decision === expectedDecision &&
    nonempty(value.principalId) &&
    nonempty(value.requestId) &&
    nonempty(value.decidedAt) &&
    value.delivery === "committed"
  );
}

function isCaptureReceipt(
  value: unknown,
  expectedCaptureId: string,
  expectedScope: string,
  expectedPayloadDigest: Sha256Digest,
): value is RemoteCaptureReceipt {
  if (
    !object(value) ||
    value.captureId !== expectedCaptureId ||
    value.scope !== expectedScope ||
    value.payloadDigest !== expectedPayloadDigest ||
    !nonempty(value.receivedAt) ||
    !nonempty(value.receiptDigest) ||
    typeof value.deduplicated !== "boolean"
  ) {
    return false;
  }
  try {
    const expectedReceiptDigest = hashJson("boundary.harness.remote-capture-receipt/v1", {
      captureId: value.captureId,
      scope: value.scope,
      payloadDigest: value.payloadDigest,
      receivedAt: value.receivedAt,
      ...(value.result === undefined ? {} : { result: normalizeJson(value.result as JsonValue) }),
    });
    return value.receiptDigest === expectedReceiptDigest;
  } catch {
    return false;
  }
}

/** A remote client over the host's chosen transport. Each request has one attempt. */
export function createRemoteDoorClient(options: RemoteDoorClientOptions): RemoteDoorClient {
  const baseUrl = (options.baseUrl ?? "http://harness.local").replace(/\/+$/u, "");
  const mount = remotePath(options.basePath);
  const locHeader = locationHeaderName(options.app);
  const capHeader = capabilitiesHeaderName(options.app);

  function makeRequest(
    path: string,
    { location, signal }: RemoteDoorRequestOptions,
    requestId: string,
    payload?: Record<string, unknown>,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Request {
    const headers = new Headers(options.headers);
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);
    const target = location ?? options.location;
    if (target) headers.set(locHeader, target);
    if (options.capabilities) headers.set(capHeader, JSON.stringify(options.capabilities));
    headers.set("x-request-id", requestId);
    if (extraHeaders) {
      for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
    }
    if (payload === undefined) {
      return new Request(`${baseUrl}${path}`, { headers, signal, redirect: "error" });
    }
    if (options.expectedBindingDigest !== undefined) {
      headers.set(expectedBindingDigestHeader, options.expectedBindingDigest);
    }
    headers.set("content-type", "application/json; charset=utf-8");
    return new Request(`${baseUrl}${path}`, {
      method: "POST",
      headers,
      signal,
      redirect: "error",
      body: JSON.stringify({ ...payload, requestId }),
    });
  }

  async function fetchResponse(request: Request, requestId: string): Promise<
    { ok: true; response: Response } | { ok: false; failure: HarnessFailureEnvelope }
  > {
    try {
      return { ok: true, response: await options.fetch(request) };
    } catch (error) {
      return { ok: false, failure: transportFailure(error, requestId, request.method === "POST") };
    }
  }

  async function receiveJson<T>(response: Response, requestId: string, valid: (value: unknown) => value is T): Promise<T | HarnessFailureEnvelope> {
    try {
      const value: unknown = await response.json();
      if (valid(value)) return value;
    } catch {
      // Missing or malformed acknowledgements convey no information about delivery.
    }
    return carrierFailure(requestId, true);
  }

  async function send<T>(request: Request, requestId: string): Promise<HarnessEnvelope<T>> {
    const fetched = await fetchResponse(request, requestId);
    if (!fetched.ok) return fetched.failure;
    return await receiveJson(fetched.response, requestId, isHarnessEnvelope) as HarnessEnvelope<T>;
  }

  async function fetchHealth(requestOptions: RemoteDoorRequestOptions, requestId: string): Promise<HarnessHealth | HarnessFailureEnvelope> {
    const fetched = await fetchResponse(makeRequest("/health", requestOptions, requestId), requestId);
    return fetched.ok
      ? receiveJson(fetched.response, requestId, (value): value is HarnessHealth | HarnessFailureEnvelope => isHealth(value) || isFailureEnvelope(value))
      : fetched.failure;
  }

  async function checkBinding(
    expectedDigest: string | undefined,
    requestOptions: RemoteDoorRequestOptions,
    requestId: string,
  ): Promise<HarnessEnvelope<Readonly<{ bindingDigest: string }>>> {
    const health = await fetchHealth(requestOptions, requestId);
    if (!health.ok) return health;
    if (expectedDigest !== undefined && health.bindingDigest !== expectedDigest) {
      return errorEnvelope({
        code: "BINDING_DIGEST_MISMATCH", disposition: "stale", message: "The live binding digest differs from the pinned digest.", retry: "refresh",
      }, { requestId, delivery: "not_started" });
    }
    return okEnvelope({ bindingDigest: health.bindingDigest }, { requestId });
  }

  async function beforeMutation(requestOptions: RemoteDoorRequestOptions, requestId: string): Promise<HarnessFailureEnvelope | undefined> {
    if (requestOptions.signal?.aborted) return carrierFailure(requestId, false);
    if (options.expectedBindingDigest === undefined) return undefined;
    const check = await checkBinding(options.expectedBindingDigest, requestOptions, requestId);
    // An unavailable health check leaves the mutation undispatched.
    if (!check.ok) return Object.freeze({ ...check, delivery: "not_started" });
    if (requestOptions.signal?.aborted) return carrierFailure(requestId, false);
    return undefined;
  }

  function query(path: string, requestOptions: RemoteDoorEventOptions): string {
    const params = new URLSearchParams();
    if (requestOptions.scope !== undefined) params.set("scope", requestOptions.scope);
    // Core grant authentication understands location, while the door checks the requested scope separately.
    const location = requestOptions.location ?? options.location ?? requestOptions.scope;
    if (location !== undefined) params.set("location", location);
    if (requestOptions.cursor !== undefined) params.set("cursor", requestOptions.cursor);
    const search = params.toString();
    return `${path}${search ? `?${search}` : ""}`;
  }

  function get<T>(path: string, requestOptions: RemoteDoorRequestOptions): Promise<HarnessEnvelope<T>> {
    const requestId = requestOptions.requestId ?? createRequestId();
    return send<T>(makeRequest(`${mount}${path}`, requestOptions, requestId), requestId);
  }

  async function post<T>(path: string, input: RemoteDecisionInput | RemoteCaptureInput, requestOptions: RemoteDoorRequestOptions): Promise<HarnessEnvelope<T>> {
    const requestId = input.requestId ?? requestOptions.requestId ?? createRequestId();
    const blocked = await beforeMutation(requestOptions, requestId);
    if (blocked) return blocked;
    return send<T>(makeRequest(`${mount}${path}`, requestOptions, requestId, input), requestId);
  }

  return Object.freeze({
    health: () => fetchHealth({}, createRequestId()),
    assertBindingDigest: (expectedDigest = options.expectedBindingDigest) => checkBinding(expectedDigest, {}, createRequestId()),
    presence: (requestOptions = {}) => get<CoarsePresenceSnapshot>(query("/presence", requestOptions), requestOptions),
    getProposal: (id, requestOptions = {}) => get<RemoteProposalInspection>(query(`/proposals/${encodeURIComponent(id)}`, requestOptions), requestOptions),
    decideProposal: async (id, input, requestOptions = {}) => {
      const requestId = input.requestId ?? requestOptions.requestId ?? createRequestId();
      const result = await post<RemoteDecisionReceipt>(
        query(`/proposals/${encodeURIComponent(id)}/decide`, requestOptions),
        { ...input, requestId },
        requestOptions,
      );
      if (result.ok && !isDecisionReceipt(result.value, id, input.proposalDigest, input.decision)) {
        return carrierFailure(requestId, true);
      }
      return result;
    },
    submitCapture: async (input, requestOptions = {}) => {
      const requestId = input.requestId ?? requestOptions.requestId ?? createRequestId();
      let expectedPayloadDigest: Sha256Digest;
      try {
        expectedPayloadDigest = hashJson("boundary.harness.remote-capture/v1", {
          captureId: input.captureId,
          scope: input.scope,
          capturedAt: input.capturedAt,
          payload: normalizeJson(input.payload),
        });
      } catch {
        return errorEnvelope(
          {
            code: "REMOTE_INVALID_BODY",
            disposition: "validation",
            message: "The capture payload is not valid JSON.",
            retry: "after-correction",
          },
          { requestId, delivery: "not_started" },
        );
      }
      const result = await post<RemoteCaptureReceipt>("/captures", { ...input, requestId }, {
        ...requestOptions,
        location: requestOptions.location ?? options.location ?? input.scope,
      });
      if (result.ok && !isCaptureReceipt(result.value, input.captureId, input.scope, expectedPayloadDigest)) {
        return carrierFailure(requestId, true);
      }
      return result;
    },
    getCapture: (id, requestOptions = {}) => get<RemoteCaptureReceipt>(query(`/captures/${encodeURIComponent(id)}`, requestOptions), requestOptions),
    pollEvents: (requestOptions = {}) => get<RemoteEventPage>(query("/events/poll", requestOptions), requestOptions),
    async openEventStream(requestOptions = {}) {
      const requestId = requestOptions.requestId ?? createRequestId();
      const request = makeRequest(
        `${mount}${query("/events", requestOptions)}`,
        requestOptions,
        requestId,
        undefined,
        {
          accept: "text/event-stream",
          ...(requestOptions.cursor === undefined ? {} : { "last-event-id": requestOptions.cursor }),
        },
      );
      const fetched = await fetchResponse(request, requestId);
      if (!fetched.ok) return fetched.failure;
      const { response } = fetched;
      if (response.ok && response.body && response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/event-stream") return response;
      return receiveJson(response, requestId, isFailureEnvelope);
    },
    async invoke<Output = JsonValue>(operation: string, input?: JsonValue, invokeOptions: HarnessInvokeOptions = {}) {
      // A fresh client preserves this door's per-mutation health check.
      try {
        return await createHarnessClient(options).invoke<Output>(operation, input, invokeOptions);
      } catch (error) {
        if (error instanceof HarnessInvocationError) return error.envelope;
        throw error;
      }
    },
  } satisfies RemoteDoorClient);
}

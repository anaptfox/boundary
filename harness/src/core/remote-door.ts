import { guardRawWireBytes, HandoffError, validateHandoffLimits, type HandoffLimits } from "@foxworth/boundary/handoff";
import {
  hashJson,
  jsonEquals,
  normalizeJson,
  type JsonObject,
  type JsonValue,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import { expectedBindingDigestHeader } from "./capabilities";
import { errorEnvelope, okEnvelope } from "./envelopes";
import { createObservationBus, isLagEvent, type HarnessEvent, type HarnessLagEvent, type ObservationBus } from "./events";
import { createRemoteAccess, type RemoteAccessOptions } from "./remote-door-access";
import {
  count,
  isDecisionReceipt,
  nonempty,
  object,
  remotePath,
  routeId,
  type CoarsePresenceSnapshot,
  type CoarsePresenceState,
  type RemoteCapture,
  type RemoteCaptureReceipt,
  type RemoteDecision,
  type RemoteDecisionReceipt,
  type RemoteDisplayEvent,
  type RemoteEventPage,
  type RemoteProposal,
  type RemoteProposalInput,
  type RemoteProposalInspection,
} from "./remote-door-protocol";
import { buildProposal, proposalStatus, type ProposalRecord } from "./remote-door-proposals";
import { invalidBody, payloadTooLarge, refusal, respond, scopeDenied } from "./remote-door-responses";
import type { HarnessRequestContext } from "./server-types";

export type RemoteDoorOptions = RemoteAccessOptions & Readonly<{
  /** The manifest digest of the Binding mounted by the host's Harness server. */
  bindingDigest: Sha256Digest;
  /** Full mount path as seen by the server's custom route handler. Defaults to /remote. */
  basePath?: string;
  /** Supply a bus whose events are suitable for delivery to callers authorized for their locations. */
  observations?: ObservationBus;
  /** Runs once per reserved capture ID within a scope for the lifetime of the door. */
  onCapture?(capture: RemoteCapture, info: HarnessRequestContext): JsonValue | void | Promise<JsonValue | void>;
  clock?: () => string;
  maxReplayBuffer?: number;
  /** Capture and decision bodies over `maxPayloadBytes` are refused before JSON parsing. */
  handoffLimits?: Partial<HandoffLimits>;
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

type CaptureRecord = Readonly<{ scope: string; payloadDigest: Sha256Digest }> & (
  | Readonly<{ state: "in_flight" | "unknown" }>
  | Readonly<{ state: "acknowledged"; receipt: RemoteCaptureReceipt }>
);

const presenceStates: readonly CoarsePresenceState[] = ["idle", "active", "awaiting_approval", "busy", "offline"];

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
  const { canAccess, authenticateLiveCaller, createCheckedSseResponse } = createRemoteAccess(options);
  const presence = new Map<string | undefined, CoarsePresenceSnapshot>();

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
              buildProposal(proposal, bindingDigest).proposalDigest !== proposal.proposalDigest ||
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
        status: proposalStatus(record, clock),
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
    const status = proposalStatus(record, () => decidedAt);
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

  function createProposal(input: RemoteProposalInput): RemoteProposal {
    if (!review) throw new TypeError("Remote review is disabled.");
    const proposal = buildProposal(input, bindingDigest);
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
      if (!record || proposalStatus(record, clock) !== "pending") return false;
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
          return createCheckedSseResponse(observations, request, liveInfo, scope, sinceCursor, principalId);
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

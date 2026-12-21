import type { JsonValue } from "@foxworth/boundary/program";
import type { ControlClock, ControlJournal, ControlPolicy, ControlTarget, Proposal } from "./types";

/** Only the dependencies needed to prepare and persist a proposal. */
export type ControlRequestOptions<Actor> = {
  readonly journal: Pick<ControlJournal, "nextId" | "createProposal"> &
    Partial<
      Pick<
        ControlJournal,
        "findProposalByIdempotencyKey" | "isNotAppliedFenced" | "listProposals"
      >
    >;
  readonly policy: Pick<ControlPolicy<Actor>, "identify" | "request">;
  readonly clock: ControlClock;
  readonly isRevoked?: (revocationKey: string) => boolean;
};

export type ControlRequest<Actor, Context> = {
  readonly actor: Actor;
  readonly context: Context;
  readonly target: ControlTarget;
  readonly input: unknown;
  readonly idempotencyKey?: string;
  readonly preconditions?: JsonValue;
  readonly revocationKey?: string;
};

/** Proposal-creation authority used by request-mode Host contributions. */
export interface ControlRequester<Actor, Context = unknown> {
  request<Preview extends JsonValue = JsonValue, Output = unknown>(
    request: ControlRequest<Actor, Context>,
  ): Promise<Proposal<Preview, Output>>;
}

/** A portable lookup key. Access is still scoped by the host-issued reader. */
export type ProposalReference = Readonly<{ id: string; proposalDigest: string }>;

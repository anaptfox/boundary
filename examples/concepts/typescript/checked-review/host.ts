import {
  type InferSchema,
  type InteractionInstallation,
  type InvocationObservationDetail,
  type InvocationObserver,
  b,
  bindAuthorizedProjection,
  compileInteractions,
  defineInteraction,
  installInteractions,
  projectInteractions,
  realizeDirect,
  realizeRequest,
} from "@foxworth/boundary";
import { RemoteInvocationError, createProjectionClient, handlesFromBinding } from "@foxworth/boundary/client";
import {
  ControlError,
  type ControlHook,
  type ControlPolicy,
  createControlCapabilities,
  digestControlRealization,
  normalizePublicProposal,
} from "@foxworth/boundary/control";
import { contributeControlRequests } from "@foxworth/boundary/control/host";
import { createCheckedHandoff, type HandoffOutcome } from "@foxworth/boundary/handoff";
import {
  type InvocationObservation,
  type JsonValue,
  type PortableSchema,
  hashJson,
  isPortableSchema,
  jsonEquals,
  normalizeJson,
  validateSchemaValue,
} from "@foxworth/boundary/program";
import { SqliteJournal } from "../control-durable/sqliteJournal.ts";
import { createShortlistStore, scope, shortlist, shortlistInput } from "./shortlist.ts";

const requester = { id: "shortlist-assistant", role: "requester" } as const;
const reviewer = { id: "studio-reviewer", role: "reviewer" } as const;
type Actor = typeof requester | typeof reviewer;
type Context = Readonly<{ actor: Actor; callId: string }>;

const requestRealizationId = "shortlist:request:1";
const executionRealizationId = "shortlist:execute:1";
const proposalReference = b.object({
  id: b.string({ minLength: 1 }),
  proposalDigest: b.string({ pattern: "^sha256:[0-9a-f]{64}$" }),
});
const approvalStatus = b.object({
  status: b.enum(["completed", "not-applied", "uncertain"]),
});
const receipt = b.object({
  id: b.string(),
  proposalDigest: b.string(),
  saved: shortlist,
});
const definitions = {
  proposeShortlist: defineInteraction({
    id: "studio.shortlist.propose",
    description: "Request a reviewed change to the studio shortlist.",
    input: shortlistInput,
    output: shortlist,
    reads: ["shortlist"],
    changes: ["shortlist"],
  }),
  approve: defineInteraction({
    id: "studio.shortlist.approve",
    description: "Confirm a reviewed shortlist and execute its exact approved proposal.",
    input: proposalReference,
    output: approvalStatus,
    changes: ["shortlist"],
  }),
  readReceipt: defineInteraction({
    id: "studio.shortlist.receipt",
    description: "Find the receipt for the original shortlist proposal.",
    input: proposalReference,
    output: b.nullable(receipt),
    reads: ["shortlist"],
  }),
} as const;

export type ApprovalReply = "delivered" | "lost" | "invalid";

function parse<Value extends JsonValue>(schema: PortableSchema<Value>, value: unknown): Value {
  const normalized = normalizeJson(value);
  const [issue] = validateSchemaValue(schema, normalized);
  if (issue !== undefined) throw new Error(`Invalid shortlist record at ${issue.path}`);
  return normalized as Value;
}

function admit(role: Actor["role"], context: Context) {
  return context.actor.role === role
    ? { decision: "allow" as const, context }
    : { decision: "deny" as const, reason: `Required studio role: ${role}` };
}

const decision = (actor: Actor, role: Actor["role"]) =>
  actor.role === role ? { allow: true as const } : { allow: false as const, reason: `Required studio role: ${role}` };

export async function createCheckedReview(options: {
  readonly database?: string;
  readonly approvalReply?: ApprovalReply;
  readonly receiptVisible?: boolean;
} = {}) {
  const journal = new SqliteJournal(options.database ?? ":memory:");
  try {
    return await createHost(journal, options);
  } catch (error) {
    journal.close();
    throw error;
  }
}

type HostOptions = Readonly<{ approvalReply?: ApprovalReply; receiptVisible?: boolean }>;

async function createHost(journal: SqliteJournal, options: HostOptions) {
  const store = createShortlistStore(journal, Date.now);
  const compiled = compileInteractions(definitions);
  const proposalHandle = compiled.handles.proposeShortlist;
  const readerScope = { tenant: scope, interactionIds: [proposalHandle.interactionId] };
  const state = b.object({ revision: b.integer({ minimum: 0 }) });
  const observations: { event: InvocationObservation; detail?: InvocationObservationDetail }[] = [];
  const observation: InvocationObserver<Context> = {
    correlate: ({ callId }) => ({ callId }),
    publish: (event, detail) => { observations.push({ event, detail }); },
  };
  const policy: ControlPolicy<Actor> = {
    identify: (actor) => actor.id,
    request: ({ actor }) => decision(actor, "requester"),
    approve: ({ actor }) => decision(actor, "reviewer"),
    grant: ({ actor, approvals }) => approvals.some((approval) => approval.approvedBy === reviewer.id)
      ? decision(actor, "reviewer")
      : { allow: false, reason: "The original review is missing" },
    execute: ({ actor }) => decision(actor, "reviewer"),
    reconcile: ({ actor }) => decision(actor, "reviewer"),
    preflight: ({ proposal }) => {
      if (parse(state, proposal.state).revision !== store.read().revision) {
        throw new Error("The reviewed revision changed");
      }
    },
  };
  const hook: ControlHook<
    InferSchema<typeof shortlistInput>, InferSchema<typeof shortlist>,
    InferSchema<typeof state>, InferSchema<typeof shortlist>, typeof state, typeof shortlist, Context
  > = {
    // This checked-in example versions its realization explicitly.
    realizationDigest: hashJson("checked-review.example/v1", "shortlist-sqlite-1"),
    state,
    preview: shortlist,
    plan: ({ input }) => {
      const current = store.read();
      if (input.expectedRevision !== current.revision) throw new Error("The reviewed revision changed");
      return {
        subject: scope,
        baseline: current,
        baselineSummary: `Studio shortlist revision ${current.revision}`,
        effects: [{ kind: "sqlite", action: "replace", resource: "studio/shortlist" }],
        state: { revision: current.revision },
        preview: { revision: current.revision + 1, titles: input.titles },
      };
    },
    apply: ({ input, proposal, lease }) => store.apply(input, proposal.proposalDigest, lease),
    verify: ({ output, proposal }) => {
      const saved = store.effect(proposal.proposalDigest);
      return saved && jsonEquals(saved, output)
        ? { ok: true, evidence: { proposalDigest: proposal.proposalDigest, revision: saved.revision } }
        : { ok: false, message: "The original SQLite effect does not match" };
    },
    reconcile: ({ proposal }) => {
      const saved = store.effect(proposal.proposalDigest);
      return saved === undefined
        ? { status: "not-applied", reason: "The fenced effect has no SQLite record" }
        : { status: "completed", value: saved };
    },
  };
  const control = digestControlRealization<Context>({
    compileSchema(schema) {
      if (!isPortableSchema(schema)) throw new Error("The example requires portable schemas");
      return { contract: schema };
    },
  }, {
    interactionId: proposalHandle.interactionId,
    contractDigest: proposalHandle.contractDigest,
  }, hook);

  let installation: InteractionInstallation<Context>;
  const capabilities = createControlCapabilities({
    journal,
    policy,
    clock: { now: Date.now },
    executor: { owner: "studio-review-host" },
  }, {
    inspect: () => ({
      installationId: installation.installationId,
      installationDigest: installation.manifest.installationDigest,
      programDigest: installation.manifest.program.programDigest,
    }),
    resolve: (target) => {
      if (
        target.interactionId !== proposalHandle.interactionId ||
        target.contractDigest !== proposalHandle.contractDigest ||
        target.controlDigest !== control.controlDigest ||
        target.controlRealizationDigest !== hook.realizationDigest ||
        target.requestRealizationId !== requestRealizationId ||
        target.executionRealizationId !== executionRealizationId
      ) throw new Error("The shortlist realization changed");
      return {
        target,
        hook: control.hook,
        parseInput: (value) => parse(shortlistInput, value),
        parseState: (value) => parse(state, value),
        parsePreview: (value) => parse(shortlist, value),
        parseOutput: (value) => parse(shortlist, value),
      };
    },
  }, readerScope);

  async function original(reference: InferSchema<typeof proposalReference>) {
    try {
      const status = await capabilities.reader.status(reference.id);
      return status.proposal.proposalDigest === reference.proposalDigest ? status : undefined;
    } catch (error) {
      if (error instanceof ControlError && error.code === "CONTROL_UNKNOWN_PROPOSAL") return undefined;
      throw error;
    }
  }

  const requests = contributeControlRequests(compiled, capabilities.requester, {
    proposeShortlist: {
      interaction: proposalHandle,
      control,
      executionRealizationId,
      actor: (context) => context.actor,
    },
  });
  ({ installation } = installInteractions<typeof definitions, Context>(compiled, {
    installationId: "checked-shortlist-demo",
    realizations: {
      proposeShortlist: realizeRequest(requests, requestRealizationId),
      approve: realizeDirect(async (reference: InferSchema<typeof proposalReference>, context: Context) => {
        const status = await original(reference);
        if (status === undefined) return { status: "not-applied" };
        await capabilities.admin.approve(status.proposal.id, context.actor);
        const grant = await capabilities.admin.grant(status.proposal.id, context.actor);
        try {
          const result = await capabilities.admin.execute(grant, context.actor, context);
          return { status: result.status };
        } catch (error) {
          if (error instanceof ControlError && error.code === "CONTROL_PREFLIGHT_FAILED") {
            return { status: "not-applied" };
          }
          throw error;
        }
      }, "shortlist:approve:1"),
      readReceipt: realizeDirect(async (reference: InferSchema<typeof proposalReference>, context: Context) => {
        const status = await original(reference);
        if (status?.proposal.requestedBy !== context.actor.id ||
          !status.receipt || options.receiptVisible === false) return null;
        return {
          id: status.receipt.id,
          proposalDigest: status.receipt.proposalDigest,
          saved: parse(shortlist, status.receipt.output),
        };
      }, "shortlist:receipt:1"),
    },
  }));

  const requestProjection = projectInteractions(compiled, { proposeShortlist: "request", readReceipt: "direct" });
  const reviewProjection = projectInteractions(compiled, { approve: "direct" });
  const requestBinding = bindAuthorizedProjection(requestProjection, installation, {
    admit: ({ context }: { context: Context }) => admit("requester", context),
    observation,
  });
  const reviewBinding = bindAuthorizedProjection(reviewProjection, installation, {
    admit: ({ context }: { context: Context }) => admit("reviewer", context),
    observation,
  });
  if (requestBinding.status !== "bound" || reviewBinding.status !== "bound") {
    throw new Error("The shortlist cannot be bound");
  }

  const local = requestBinding.binding.connect();
  const requestHandoff = await createCheckedHandoff<Context>(requestBinding.binding);
  const requestClient = createProjectionClient({
    inspect: async () => requestHandoff.manifest,
    invoke: (invocation) => requestHandoff.invoke(invocation, {
      actor: requester, callId: invocation.mode === "request" ? "request" : "receipt",
    }),
  });
  const reviewHandoff = await createCheckedHandoff<Context>(reviewBinding.binding);
  let approvalSends = 0;
  const reviewClient = createProjectionClient({
    inspect: async () => reviewHandoff.manifest,
    async invoke(invocation) {
      approvalSends++;
      const outcome = await reviewHandoff.invoke(invocation, { actor: reviewer, callId: "review" });
      return showApprovalReply(outcome, options.approvalReply ?? "delivered");
    },
  });
  const handles = await handlesFromBinding(requestClient);

  return {
    async request(input: InferSchema<typeof shortlistInput>, path: "local" | "handoff") {
      if (path === "local") {
        const value = await local.request(requestProjection.handles.proposeShortlist, input, {
          actor: requester, callId: "request",
        });
        return checkedProposal(value);
      }
      const handle = handles.proposeShortlist;
      if (!handle?.modes.includes("request")) throw new Error("Shortlist review is unavailable to this caller");
      return checkedProposal(await requestClient.request(handle, input));
    },
    async approve(reference: InferSchema<typeof proposalReference>) {
      try {
        const result = await reviewClient.call(reviewProjection.handles.approve, reference);
        return { status: result.status };
      } catch (error) {
        if (!(error instanceof RemoteInvocationError)) throw error;
        return { status: error.certainty, phase: error.phase };
      }
    },
    readReceipt: (reference: InferSchema<typeof proposalReference>) =>
      requestClient.call(requestProjection.handles.readReceipt, reference),
    requestClient,
    revokeRequester: () => requestBinding.controller.revoke(),
    readShortlist: store.read,
    writeCount: store.writeCount,
    approvalSends: () => approvalSends,
    observations: () => [...observations],
    close: () => journal.close(),
  };
}

function checkedProposal(value: unknown) {
  const proposal = normalizePublicProposal(value, "shortlist.proposal");
  return { ...proposal, preview: parse(shortlist, proposal.preview) };
}

function showApprovalReply(outcome: HandoffOutcome, reply: ApprovalReply): HandoffOutcome {
  if (reply === "lost") throw new Error("Example dropped the reply after host dispatch");
  if (reply === "invalid") return { ...outcome, realizationId: "example:wrong-realization" };
  return outcome;
}

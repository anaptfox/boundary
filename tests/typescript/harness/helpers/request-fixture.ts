import type {
  CompiledInteractions,
  InteractionDefinitions,
  InteractionHandle,
  InteractionInstallation,
} from "@foxworth/boundary";
import {
  createControlRequester,
  digestControlRealization,
  type ControlJournal,
  type ProposalRecord,
} from "@foxworth/boundary/control";
import { contributeControlRequests } from "@foxworth/boundary/control/host";
import type { JsonObject, JsonValue, Sha256Digest } from "@foxworth/boundary/program";

/**
 * Build a public-API `Control` request contribution for one interaction in tests
 * without importing any Boundary internals.
 */
export function createTestRequestContribution<
  Definitions extends InteractionDefinitions,
  Alias extends keyof Definitions & string,
  Context,
>(options: Readonly<{
  compiled: CompiledInteractions<Definitions>;
  alias: Alias;
  handle: InteractionHandle<Definitions[Alias]>;
  getInstallation: () => InteractionInstallation<Context>;
  executionRealizationId: string;
  preview: (input: JsonValue, context: Context) => JsonObject;
  realizationDigest?: Sha256Digest;
}>) {
  let nextId = 0;
  const proposals: ProposalRecord[] = [];
  const forbidden = async (): Promise<never> => {
    throw new Error("request path crossed into admin authority");
  };
  const journal: ControlJournal = {
    nextId: () => `proposal-${++nextId}`,
    createProposal: async (record) => {
      proposals.push(record);
      return { kind: "created", record };
    },
    getProposal: async (id) => proposals.find((p) => p.id === id),
    findProposalByDigest: async (digest) => proposals.find((p) => p.proposalDigest === digest),
    listProposals: async () => proposals,
    createApproval: forbidden,
    getApproval: forbidden,
    listApprovals: forbidden,
    createGrant: forbidden,
    getGrant: forbidden,
    findGrantByProposalDigest: forbidden,
    createAttempt: forbidden,
    compareAndSwapAttempt: forbidden,
    getAttempt: forbidden,
    findAttemptByProposalDigest: forbidden,
    createReceipt: forbidden,
    getReceipt: forbidden,
    findReceiptByProposalDigest: forbidden,
  };

  const control = digestControlRealization<Context>(
    { compileSchema: (schema) => ({ contract: schema as Record<string, never> }) },
    {
      interactionId: options.handle.interactionId,
      contractDigest: options.handle.contractDigest,
    },
    {
      realizationDigest:
        options.realizationDigest ?? (`sha256:${"a".repeat(64)}` as Sha256Digest),
      state: { type: "object" },
      preview: { type: "object" },
      plan: ({ input, context }: { input: unknown; context: Context }) => ({
        subject: { kind: "harness-test", id: options.handle.interactionId },
        baseline: {},
        baselineSummary: "unchanged",
        effects: [{ kind: options.handle.interactionId, action: "propose", resource: "test" }],
        state: {},
        preview: options.preview(input as JsonValue, context),
      }),
      apply: () => ({}),
      verify: () => ({ ok: true }),
      reconcile: () => ({ status: "uncertain" }),
    },
  );

  const requester = createControlRequester<string, Context>(
    {
      journal,
      clock: { now: () => 100 },
      policy: {
        identify: (actor) => actor,
        request: () => ({ allow: true }),
      },
    },
    {
      inspect: () => {
        const inst = options.getInstallation();
        return {
          installationId: inst.installationId,
          installationDigest: inst.manifest.installationDigest,
          programDigest: inst.manifest.program.programDigest,
        };
      },
      resolve: (target) => ({
        target,
        hook: control.hook,
        parseInput: (value) => value,
        parseState: (value) => value,
        parsePreview: (value) => value,
        parseOutput: (value) => value,
      }),
    },
  );

  const contribution = {
    [options.alias]: {
      interaction: options.handle,
      control,
      executionRealizationId: options.executionRealizationId,
      actor: () => "guest",
    },
  } as unknown as Parameters<typeof contributeControlRequests<Definitions, string, Context>>[2];

  return contributeControlRequests(options.compiled, requester, contribution);
}

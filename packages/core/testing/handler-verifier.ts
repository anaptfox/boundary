import { validateSchemaValue, type JsonValue } from "@foxworth/boundary/program";
import {
  bindProjection, pickProjection, projectAllDirect,
  type InteractionInstallation, type BindingInvocation, type ProjectionBinding,
  type RawInvocationOutcome,
} from "@foxworth/boundary";
import { generateInvalidSamples, generateValidSamples } from "./schema-samples";

export type HandlerVerificationFailure = Readonly<{ interaction: string; input: JsonValue; phase: "valid" | "invalid"; message: string }>;
export type HandlerVerificationReport = Readonly<{ ok: boolean; checkedInteractions: number; validCasesRun: number; invalidCasesRun: number; failures: readonly HandlerVerificationFailure[] }>;

export type BindingVerificationReport = HandlerVerificationReport & Readonly<{
  returned: number;
  denied: number;
  declaredErrors: number;
  skippedRequests: readonly string[];
}>;

/**
 * Run generated cases through an existing Binding, including its real admission checks.
 * Direct calls can mutate state. Use a disposable fixture. Request modes are never invoked.
 * Select one alias per fixture when earlier mutations could invalidate later probes.
 * A denial or declared error is a legal outcome, not evidence of a successful handler return.
 */
export async function verifyDirectBinding<Context>(
  binding: Pick<ProjectionBinding, "manifest" | "resolve"> & {
    invoke(request: BindingInvocation, context: Context): Promise<RawInvocationOutcome>;
  },
  context: NoInfer<Context>,
  options: { maxSamplesPerInteraction?: number; aliases?: readonly string[] } = {},
): Promise<BindingVerificationReport> {
  const failures: HandlerVerificationFailure[] = [];
  let validCasesRun = 0, invalidCasesRun = 0, checkedInteractions = 0;
  let returned = 0, denied = 0, declaredErrors = 0;
  const skippedRequests: string[] = [];
  const selected = options.aliases && new Set(options.aliases);
  // Resolve the entire selection before any handler can run.
  for (const alias of selected ?? []) {
    if (!binding.manifest.interactions.some(entry => entry.alias === alias)) {
      throw new Error(`Unknown binding alias: ${alias}`);
    }
  }
  for (const entry of binding.manifest.interactions) {
    if (selected && !selected.has(entry.alias)) continue;
    if (entry.mode === "request") {
      skippedRequests.push(entry.interactionId);
      continue;
    }
    const { alias, interactionId } = entry;
    const descriptor = binding.manifest.expectedProgram.interactions.find(d => d.contract.id === interactionId);
    const interaction = binding.resolve(interactionId);
    if (!descriptor || !interaction) throw new Error(`Unresolved binding entry: ${alias}`);
    const { inputSchema } = descriptor.contract;
    checkedInteractions++;
    // Raw invocation accepts malformed samples even for zero-input handles. A typed
    // call would silently send null and interpret the sample as the caller context.
    const invoke = (input: JsonValue) => binding.invoke({ interaction, mode: "direct", input }, context);
    const samples = generateValidSamples(inputSchema, { maxSamples: options.maxSamplesPerInteraction });
    if (!samples.length && options.maxSamplesPerInteraction !== 0) {
      failures.push({ interaction: alias, input: null, phase: "valid", message: "no valid sample generated" });
    }
    for (const input of samples) {
      validCasesRun++;
      try {
        const { result } = await invoke(input);
        if (result.kind === "returned") returned++;
        else if (result.kind === "denied") denied++;
        else if (result.kind === "declared-error") declaredErrors++;
        else failures.push({ interaction: alias, input, phase: "valid", message: result.kind === "fault" ? result.cause : "unexpected proposal" });
      } catch {
        failures.push({ interaction: alias, input, phase: "valid", message: "invocation failed" });
      }
    }
    for (const input of generateInvalidSamples(inputSchema)) {
      // A heuristic generator must never submit a legal write as a rejection probe.
      if (!validateSchemaValue(inputSchema, input).length) continue;
      invalidCasesRun++;
      try {
        const { result, certainty } = await invoke(input);
        if (result.kind === "fault" && result.cause === "invalid-input" && certainty === "not-started") continue;
        failures.push({ interaction: alias, input, phase: "invalid", message: result.kind === "returned" ? "invalid input was accepted" : "invalid input did not fail before start" });
      } catch {
        failures.push({ interaction: alias, input, phase: "invalid", message: "invalid input did not fail before start" });
      }
    }
  }
  return Object.freeze({
    ok: !failures.length && checkedInteractions > 0, checkedInteractions, validCasesRun, invalidCasesRun,
    returned, denied, declaredErrors, skippedRequests: Object.freeze(skippedRequests), failures: Object.freeze(failures),
  });
}

export async function verifyDirectHandlers(options: {
  compiled: any; installation: any; context?: unknown; aliases?: readonly string[];
  maxSamplesPerInteraction?: number; admit?: (context: unknown) => unknown;
}): Promise<HandlerVerificationReport> {
  const all = projectAllDirect(options.compiled);
  const projection = options.aliases ? pickProjection(all, ...options.aliases) : all;
  const bound = bindProjection(projection, options.installation as InteractionInstallation<unknown>, {
    admit: (options.admit ?? (() => ({ decision: "allow" }))) as never,
  });
  if (bound.status !== "bound") return Object.freeze({ ok: false, checkedInteractions: 0, validCasesRun: 0, invalidCasesRun: 0,
    failures: Object.freeze([{ interaction: "<binding>", input: null, phase: "valid" as const, message: "projection did not bind" }]) });
  const { ok, checkedInteractions, validCasesRun, invalidCasesRun, failures } =
    await verifyDirectBinding(bound.binding, options.context, { maxSamplesPerInteraction: options.maxSamplesPerInteraction });
  return Object.freeze({ ok, checkedInteractions, validCasesRun, invalidCasesRun, failures });
}

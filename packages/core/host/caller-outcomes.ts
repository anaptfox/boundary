import { restoreDeclaredInteractionError } from "./definitions";
import { InteractionFault, type InteractionFaultCause, type InteractionFaultCertainty } from "./errors";
import { copyHostFaultDiagnostic } from "./fault-diagnostics";
import type { RequestCallOptions } from "./request-contributions";
import type { RawInvocationOutcome, DefinitionErrors, DefinitionInput, DefinitionOutput, HandleDefinition, InteractionHandle, ProjectedInteractionHandle } from "./types";

export type DeclaredErrorOutcome<Errors> = keyof Errors extends never ? never : {
  [Code in keyof Errors & string]: Readonly<{ kind: "declared-error"; code: Code; details: Errors[Code]; certainty: "completed" }>;
}[keyof Errors & string];
export type DirectOutcome<Output, Errors> = Readonly<{ kind: "ok"; value: Output; certainty: "completed" }> | DeclaredErrorOutcome<Errors> | Readonly<{ kind: "denied"; certainty: "not-started" }> | Readonly<{ kind: "fault"; cause: InteractionFaultCause; certainty: InteractionFaultCertainty; message: string }>;
export type RequestOutcome<Proposal> = Readonly<{ kind: "proposed"; proposal: Proposal; certainty: "not-started" }> | Readonly<{ kind: "denied"; certainty: "not-started" }> | Readonly<{ kind: "fault"; cause: InteractionFaultCause; certainty: InteractionFaultCertainty; message: string }>;

// Only a live local outcome can reconstruct an authenticated declared error.
// A copied record still has useful data, but cannot identify a checked contract.
const provenance = new WeakMap<object, {
  interactionId: string;
  digest: RawInvocationOutcome["expectedContractDigest"];
}>();

export function outcomeRecord(raw: RawInvocationOutcome) {
  const result = raw.result;
  if (result.kind === "returned") return Object.freeze({ kind: "ok", value: result.value, certainty: "completed" });
  if (result.kind === "proposed") return Object.freeze({ kind: "proposed", proposal: result.proposal, certainty: "not-started" });
  if (result.kind === "declared-error") {
    const outcome = Object.freeze({ ...result, certainty: "completed" });
    provenance.set(outcome, { interactionId: raw.interactionId, digest: raw.expectedContractDigest });
    return outcome;
  }
  if (result.kind === "denied") return Object.freeze({ kind: "denied", certainty: "not-started" });
  const out = Object.freeze({ kind: "fault", cause: result.cause, certainty: raw.certainty === "completed" ? "unknown" : raw.certainty, message: "interaction invocation failed" });
  copyHostFaultDiagnostic(raw, out);
  return out;
}

export function unwrapOutcome<Output, Errors>(outcome: DirectOutcome<Output, Errors>): Output;
export function unwrapOutcome<Proposal>(outcome: RequestOutcome<Proposal>): Proposal;
export function unwrapOutcome(outcome: any): unknown {
  if (outcome.kind === "ok") return outcome.value;
  if (outcome.kind === "proposed") return outcome.proposal;
  if (outcome.kind === "declared-error") {
    const identity = provenance.get(outcome);
    if (!identity) throw new TypeError("Unwrapping a declared error requires the original local outcome");
    throw restoreDeclaredInteractionError(identity.interactionId, identity.digest, outcome.code, outcome.details);
  }
  if (outcome.kind === "denied") throw new InteractionFault("denied", "not-started", "interaction admission was denied");
  const fault = new InteractionFault(outcome.cause, outcome.certainty, outcome.message);
  copyHostFaultDiagnostic(outcome, fault);
  throw fault;
}

type Modes<H> = H extends ProjectedInteractionHandle<InteractionHandle, infer M, any> ? M[number] : never;
type Definition<H> = H extends ProjectedInteractionHandle<infer Handle, any, any> ? HandleDefinition<Handle> : never;
type Args<H, C> = H extends ProjectedInteractionHandle<infer Handle, any, any>
  ? Handle extends { readonly inputArity: 0 }
    ? [C] extends [void] ? readonly [] : readonly [context: C]
    : [C] extends [void] ? readonly [input: DefinitionInput<HandleDefinition<Handle>>] : readonly [input: DefinitionInput<HandleDefinition<Handle>>, context: C]
  : never;
type RequestArgs<H, C> = H extends ProjectedInteractionHandle<infer Handle, any, any>
  ? Handle extends { readonly inputArity: 0 }
    ? [C] extends [void] ? readonly [options?: RequestCallOptions] : readonly [context: C, options?: RequestCallOptions]
    : [C] extends [void] ? readonly [input: DefinitionInput<HandleDefinition<Handle>>, options?: RequestCallOptions] : readonly [input: DefinitionInput<HandleDefinition<Handle>>, context: C, options?: RequestCallOptions]
  : never;
type DirectResult<H> = DirectOutcome<DefinitionOutput<Definition<H>>, DefinitionErrors<Definition<H>>>;
type Proposal<H> = H extends ProjectedInteractionHandle<any, readonly InteractionMode[], infer P> ? P : never;
import type { InteractionMode } from "./types";
export type DirectCallers<Handles extends Readonly<Record<string, ProjectedInteractionHandle>>, Context> = Readonly<{ [K in keyof Handles as "direct" extends Modes<Handles[K]> ? K : never]: (...args: Args<Handles[K], Context>) => Promise<DefinitionOutput<Definition<Handles[K]>>> }>;
export type TryCallers<Handles extends Readonly<Record<string, ProjectedInteractionHandle>>, Context> = Readonly<{ [K in keyof Handles as "direct" extends Modes<Handles[K]> ? K : never]: (...args: Args<Handles[K], Context>) => Promise<DirectResult<Handles[K]>> }>;
export type RequestCallers<Handles extends Readonly<Record<string, ProjectedInteractionHandle>>, Context> = Readonly<{ [K in keyof Handles as "request" extends Modes<Handles[K]> ? K : never]: (...args: RequestArgs<Handles[K], Context>) => Promise<Proposal<Handles[K]>> }>;
export type TryRequestCallers<Handles extends Readonly<Record<string, ProjectedInteractionHandle>>, Context> = Readonly<{ [K in keyof Handles as "request" extends Modes<Handles[K]> ? K : never]: (...args: RequestArgs<Handles[K], Context>) => Promise<RequestOutcome<Proposal<Handles[K]>>> }>;

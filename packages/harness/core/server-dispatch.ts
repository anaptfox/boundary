import { getHostFaultDiagnostic } from "@foxworth/boundary";
import {
  executeHandoff,
  type CheckedHandoff,
  type HandoffExecutable,
  type HandoffInvocation,
  type HandoffLimits,
  type HandoffOutcome,
} from "@foxworth/boundary/handoff";

/**
 * Boundary attaches fault diagnostics to the Binding's raw outcome, never to
 * the portable `HandoffOutcome`, so observing them means holding that outcome.
 */
export async function dispatchObserved<Context>(
  binding: HandoffExecutable,
  handoff: CheckedHandoff<Context>,
  invocation: HandoffInvocation,
  hostContext: Context,
  options: Readonly<{
    limits?: HandoffLimits;
    observer?: (diagnostic: unknown) => void;
  }>,
): Promise<HandoffOutcome> {
  const { observer } = options;
  if (!observer) return handoff.invoke(invocation, hostContext);
  let raw: unknown;
  // Prototype delegation keeps the live manifest, resolve, and seam-miss hook.
  const recording: HandoffExecutable = Object.create(binding, {
    invoke: {
      value: async (...args: unknown[]) => {
        const outcome = await binding.invoke(...args);
        raw = outcome;
        return outcome;
      },
    },
  });
  const outcome = await executeHandoff(recording, invocation, hostContext, options.limits);
  if (outcome.result.kind === "fault") {
    try {
      const observed: unknown = observer(getHostFaultDiagnostic(raw));
      void Promise.resolve(observed).catch(() => {});
    } catch {
      // A diagnostic observer can never change the caller's outcome.
    }
  }
  return outcome;
}

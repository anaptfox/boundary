import type { JsonValue } from "@foxworth/boundary/program";
import type { HarnessEnvelope, HarnessWarning } from "./envelopes";

export type HarnessHookContext = Readonly<{
  operation: string;
  requestId: string;
  location?: string;
  input?: JsonValue;
  envelope?: HarnessEnvelope<JsonValue>;
}>;

export type HarnessHook = Readonly<{
  name: string;
  timeoutMs?: number;
  onBefore?: (context: HarnessHookContext) => void | Promise<void>;
  onAfter?: (context: HarnessHookContext) => void | Promise<void>;
}>;

export type HookRunner = Readonly<{
  runBefore(context: HarnessHookContext): Promise<readonly HarnessWarning[]>;
  runAfter(context: HarnessHookContext): Promise<readonly HarnessWarning[]>;
}>;

async function runSingleHook(
  hookName: string,
  phase: "onBefore" | "onAfter",
  fn: (context: HarnessHookContext) => void | Promise<void>,
  context: HarnessHookContext,
  timeoutMs: number,
): Promise<HarnessWarning | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const execution = Promise.resolve().then(() => fn(context));
    if (timeoutMs > 0) {
      await Promise.race([
        execution,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`hook timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } else {
      await execution;
    }
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timedOut = message.includes("timed out after");
    return Object.freeze({
      code: timedOut ? "HOOK_TIMEOUT" : "HOOK_FAILED",
      hook: `${hookName}.${phase}`,
      message: `Fail-open hook ${hookName}.${phase} warned: ${message}`,
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Fail-open lifecycle hook runner. Broken or slow hooks always emit visible
 * warnings instead of blocking or locking out operations.
 */
export function createHookRunner(
  hooks: readonly HarnessHook[] = [],
  options: Readonly<{ defaultTimeoutMs?: number }> = {},
): HookRunner {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 5_000;
  const frozenHooks = Object.freeze([...hooks]);

  async function runPhase(
    phase: "onBefore" | "onAfter",
    context: HarnessHookContext,
  ): Promise<readonly HarnessWarning[]> {
    const warnings: HarnessWarning[] = [];
    for (const hook of frozenHooks) {
      const fn = hook[phase];
      if (!fn) continue;
      const warning = await runSingleHook(
        hook.name,
        phase,
        fn,
        context,
        hook.timeoutMs ?? defaultTimeoutMs,
      );
      if (warning) warnings.push(warning);
    }
    return Object.freeze(warnings);
  }

  return Object.freeze({
    runBefore: (context) => runPhase("onBefore", context),
    runAfter: (context) => runPhase("onAfter", context),
  });
}

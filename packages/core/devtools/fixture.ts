import type { ProjectedInteractionHandle, ProjectionBinding, SeamTap } from "@foxworth/boundary";
import type { ProjectionBindingManifest } from "@foxworth/boundary/program";
import type { OpenFixture } from "./behavior";

type Cleanup = () => void | Promise<void>;
type Caller = { binding: { readonly manifest: ProjectionBindingManifest }; direct: unknown; contextArgs: readonly unknown[] };

function caller<Handles extends Readonly<Record<string, ProjectedInteractionHandle>>, Context>(
  binding: ProjectionBinding<Handles, Context>,
  ...contextArgs: [Context] extends [void] ? [] : [context: NoInfer<Context>]
) {
  return { binding, contextArgs, direct: binding.connect().direct };
}

/** Run the original host flow or open its typed callers for generated cases.
 * Register cleanup immediately after acquisition. Each opening has its own stack.
 */
export function defineFixture<Host, Callers extends Record<string, Caller>>(
  create: (tools: { tap: SeamTap; caller: typeof caller; defer(cleanup: Cleanup): void }) =>
    Promise<{ subject: Host; callers: Callers }>,
): OpenFixture<Host> & { cases: OpenFixture<Callers> } {
  async function open(tap: SeamTap) {
    const stack: Cleanup[] = [];
    async function dispose() {
      const errors: unknown[] = [];
      while (stack.length) {
        try { await stack.pop()!(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
    }
    try {
      const { subject, callers } = await create({ tap, caller, defer(cleanup) { stack.push(cleanup); } });
      const bindings = Object.fromEntries(Object.entries(callers).map(([key, value]) => [key, value.binding]));
      return { subject, callers, bindings, dispose };
    } catch (error) {
      try { await dispose(); } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Fixture setup and cleanup failed");
      }
      throw error;
    }
  }
  const cases: OpenFixture<Callers> = async tap => {
    const { callers, bindings, dispose } = await open(tap);
    return { subject: callers, bindings, dispose };
  };
  return Object.assign(open, { cases });
}

export type FixtureSubject<F> = F extends OpenFixture<infer Subject> ? Subject : never;

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { createHandoffInvocation, validateHandoffInvocation } from "@foxworth/boundary/handoff";
import type { Target } from "../../../../examples/concepts/blood/bridge.ts";
import { List } from "../../../typescript/cross-language/native.ts";

// The native process validates the live manifest, builds its own projection,
// emits exactly one invocation and returns its decoded TodoList. Check the
// emitted pins independently before forwarding anything to the host.
export async function rustList(target: Target) {
  const executable = process.env.BOUNDARY_CROSS_LANGUAGE_TODO_CALLER
    ?? resolve("target/debug/examples/todo_caller");
  const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"], timeout: 10_000 });
  const closed = once(child, "close");
  const frames = createInterface({ input: child.stdout });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-8192); });
  let writeError: Error | undefined;
  child.stdin.on("error", error => { writeError = error; });
  let sent = false;
  let result: ReturnType<typeof List.parse> | undefined;
  try {
    child.stdin.write(JSON.stringify(target.manifest) + "\n");
    for await (const line of frames) {
      if (!sent) {
        const request = validateHandoffInvocation(JSON.parse(line));
        const expected = await createHandoffInvocation(target.manifest, "todos.list", "direct", { filter: "all" });
        assert.deepEqual(request, expected);
        sent = true;
        const response = await target.invoke(request);
        child.stdin.end(JSON.stringify(response) + "\n");
      } else {
        assert.equal(result, undefined, "unexpected extra Rust frame");
        result = List.parse(JSON.parse(line));
      }
    }
    const [status, signal] = await closed;
    assert.equal(signal, null, diagnostics);
    if (writeError) throw writeError;
    if (status !== 0) throw new Error(`Rust Todo ${sent ? "response" : "manifest"} rejected: ${diagnostics}`);
    assert.ok(sent && result, "missing Rust Todo output");
    return result;
  } finally {
    frames.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

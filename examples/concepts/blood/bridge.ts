import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  createHandoffInvocation, validateHandoffInvocation, validateHandoffResponse,
  validateProjectionBindingManifest,
  type HandoffInvocation, type HandoffOutcome, type ProjectionBindingManifest,
} from "@foxworth/boundary/handoff";
import type { JsonValue } from "@foxworth/boundary/program";

// Build reviewed, locally generated source only. Each build has its own package and home.
export async function withCaller<T>(source: string, use: (binary: string) => Promise<T>): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), "boundary-blood-"));
  try {
    const binary = join(cwd, "actions");
    for (const name of ["package.blood", "wire.blood"]) {
      copyFileSync(join(import.meta.dirname, "caller", name), join(cwd, name));
    }
    writeFileSync(join(cwd, "generated.blood"), source);
    execFileSync(process.env.BLOOD_BIN ?? "blood", ["build", "actions.main", "-o", binary], {
      cwd, env: { ...process.env, HOME: cwd }, stdio: "pipe", timeout: 90_000,
    });
    return await use(binary);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export interface Target {
  manifest: ProjectionBindingManifest;
  invoke(sent: HandoffInvocation): Promise<unknown>;
}

export class CallerExit extends Error {
  readonly certainty: "not-started" | "unknown";

  constructor(readonly stage: "command" | "identity" | "response", message: string, cause?: unknown) {
    super(message, { cause });
    this.certainty = stage === "response" ? "unknown" : "not-started";
  }
}

// Blood v0.0.19 (2d107f137191b2c89b36998034017627a48fbf34):
// std/io_tests.blood:139-171,285-308 covers split lines. The reader in std/io.blood:398-425
// may buffer ahead, so wait for the program to answer before sending each next line.
// compiler/std_tests/json_tag_deny_tests.blood:524-542 covers strict tagged records.
// A trusted local bridge, one process per command. The host owns actor selection.
// Blood asks for live identity, sends its invocation, then echoes its decoded reply.
export async function callBlood(
  binary: string, target: Target, method: string, input: JsonValue = null,
): Promise<HandoffOutcome> {
  const manifest = validateProjectionBindingManifest(target.manifest);
  const child = spawn(binary, [], {
    cwd: dirname(binary), env: { HOME: dirname(binary) }, timeout: 10_000,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  let writeError: Error | undefined;
  child.stdin.on("error", error => { writeError = error; });
  const lines = createInterface({ input: child.stdout });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  let phase: CallerExit["stage"] = "command";
  let expected: HandoffInvocation | undefined;
  let sent: HandoffInvocation | undefined;
  let response: unknown;
  let transportError: unknown;
  let result: HandoffOutcome | undefined;
  const write = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
  try {
    write({ method, input });
    for await (const line of lines) {
      if (!expected) {
        assert.equal(line, method);
        const entry = manifest.interactions.find(item => item.interactionId === method);
        assert(entry, "caller asked for an unselected action");
        expected = await createHandoffInvocation(manifest, method, entry.mode, input);
        const { bindingDigest, installationId, realizationId, actualContractDigest } = expected;
        write({
          control: entry.request?.controlDigest ?? "",
          bindingDigest, installationId, realizationId, actualContractDigest,
        });
        phase = "identity";
      } else if (!sent) {
        sent = validateHandoffInvocation(JSON.parse(line));
        assert.deepEqual(sent, expected);
        phase = "response";
        try {
          response = await target.invoke(sent);
        } catch (error) {
          // Once dispatched, even a rejected promise may follow a committed write.
          // Signal EOF to Blood and preserve the local error without putting it on the wire.
          transportError = error;
        }
        if (response !== undefined) write(response);
        child.stdin.end();
      } else {
        assert(!result, "unexpected extra frame");
        const decoded = JSON.parse(line);
        assert.deepEqual(decoded, response);
        result = await validateHandoffResponse(manifest, sent, decoded);
      }
    }
    const [status, signal] = await closed;
    assert.equal(signal, null, diagnostics);
    if (status !== 0 || writeError) {
      throw new CallerExit(phase, diagnostics || "Blood caller disconnected", transportError ?? writeError);
    }
    assert(result, "missing Blood reply");
    return result;
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

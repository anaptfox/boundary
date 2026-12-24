import type { Writable } from "node:stream";
import { invalidMode } from "../core/server-helpers";
import type { JsonObject, JsonValue } from "@foxworth/boundary/program";
import { createHarnessClient, HarnessInvocationError, type HarnessClient } from "../core/client";
import type { ClientCapabilities } from "../core/capabilities";
import {
  createRequestId,
  errorEnvelope,
  okEnvelope,
  type HarnessEnvelope,
} from "../core/envelopes";
import type { ServerFetch } from "../core/message-port";
import {
  exitCodeForEnvelope,
  formatCliEnvelope,
  writeNdjsonLine,
} from "./cli";

export type ParsedCliArgs = Readonly<{
  positionals: readonly string[];
  flags: Readonly<Record<string, string | boolean | readonly string[]>>;
}>;

const RESERVED_CLI_FLAGS = new Set([
  "json",
  "pretty",
  "ndjson",
  "location",
  "dir",
  "mode",
  "request-id",
  "confirm",
  "input",
  "cursor",
  "limit",
  "tag",
  "read-only",
]);

function coerceFlagValue(raw: string | boolean | readonly string[]): JsonValue {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return raw.map((item) => coerceFlagValue(item));
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(raw)) {
    const num = Number(raw);
    if (Number.isFinite(num)) return num;
  }
  return raw;
}

/** Parse CLI positional arguments and `--flag` options without external dependencies. */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  const recordFlag = (name: string, value: string | boolean) => {
    const existing = flags[name];
    if (existing === undefined) {
      flags[name] = value;
    } else if (Array.isArray(existing)) {
      existing.push(String(value));
    } else {
      flags[name] = [String(existing), String(value)];
    }
  };

  let afterDoubleDash = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        recordFlag(body.slice(0, eq), body.slice(eq + 1));
      } else if (body.startsWith("no-") && body.length > 3) {
        recordFlag(body.slice(3), false);
      } else {
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith("--")) {
          recordFlag(body, next);
          index += 1;
        } else {
          recordFlag(body, true);
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  return Object.freeze({
    positionals: Object.freeze(positionals),
    flags: Object.freeze(flags),
  });
}

function stringFlag(parsed: ParsedCliArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[value.length - 1];
  return undefined;
}

function boolFlag(parsed: ParsedCliArgs, name: string, fallback = false): boolean {
  const value = parsed.flags[name];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value !== "false" && value !== "0";
  return fallback;
}

export type RunHarnessCliOptions = (
  | Readonly<{ client: HarnessClient; app?: never; fetch?: never }>
  | Readonly<{
      client?: never;
      app: string;
      fetch: ServerFetch;
      baseUrl?: string;
      token?: string;
      capabilities?: ClientCapabilities;
      headers?: HeadersInit;
    }>
) &
  Readonly<{
    defaultLocation?: string;
    commandAliases?: Readonly<Record<string, string>>;
    stdout?: Pick<Writable, "write">;
    stderr?: Pick<Writable, "write">;
    signal?: AbortSignal;
  }>;

export type RunHarnessCliResult = Readonly<{
  exitCode: number;
  envelope?: HarnessEnvelope<unknown>;
  eventsEmitted?: number;
}>;

async function streamSseAsNdjson(
  response: Response,
  stdout: Pick<Writable, "write">,
): Promise<number> {
  if (!response.body) return 0;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let emitted = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split = buffer.indexOf("\n\n");
      while (split !== -1) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        split = buffer.indexOf("\n\n");

        let eventType = "message";
        let id: string | undefined;
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("event:")) eventType = line.slice(6).trim();
          else if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) continue;
        const rawData = dataLines.join("\n");
        let parsedData: unknown = rawData;
        try {
          parsedData = JSON.parse(rawData);
        } catch {
          // Keep raw string if non-JSON.
        }
        writeNdjsonLine(stdout, {
          ...(id === undefined ? {} : { id }),
          event: eventType,
          data: parsedData,
        });
        emitted += 1;
      }
    }
  } catch {
    // Abort or clean disconnect ends the stream.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return emitted;
}

/**
 * Thin CLI runner wiring a Boundary Harness client into progressive discovery
 * (`health`, `ops`/`list`, `search`, `describe`), live NDJSON `events`, and
 * direct `<op>` invocation with honest exit codes.
 */
export async function runHarnessCli(
  argv: readonly string[],
  options: RunHarnessCliOptions,
): Promise<RunHarnessCliResult> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const parsed = parseCliArgs(argv);
  const json = parsed.flags.json === undefined ? true : boolFlag(parsed, "json", true);
  const pretty = boolFlag(parsed, "pretty", false);
  const location =
    stringFlag(parsed, "location") ?? stringFlag(parsed, "dir") ?? options.defaultLocation;
  const requestId = stringFlag(parsed, "request-id") ?? createRequestId("cli");

  const client: HarnessClient =
    options.client ??
    createHarnessClient({
      app: options.app,
      fetch: options.fetch,
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(location === undefined ? {} : { location }),
      ...(options.token === undefined ? {} : { token: options.token }),
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
      ...(options.headers === undefined ? {} : { headers: options.headers }),
    });

  const emitEnvelope = (envelope: HarnessEnvelope<unknown>): RunHarnessCliResult => {
    const exitCode = exitCodeForEnvelope(envelope);
    const formatted = `${formatCliEnvelope(envelope, { json, pretty })}\n`;
    if (envelope.ok || json) stdout.write(formatted);
    else stderr.write(formatted);
    return Object.freeze({ exitCode, envelope });
  };

  const command = parsed.positionals[0];
  if (!command) {
    return emitEnvelope(
      errorEnvelope(
        {
          code: "MISSING_COMMAND",
          disposition: "validation",
          message: "Missing command. Use `health`, `ops`, `search <query>`, `describe <op>`, `events`, or `<operation>`.",
          retry: "after-correction",
        },
        { requestId, delivery: "not_started" },
      ),
    );
  }

  if (command === "health") {
    const health = await client.health();
    return emitEnvelope(okEnvelope(health, { requestId, delivery: "committed" }));
  }

  if (command === "ops" || command === "list") {
    return emitEnvelope(await client.listCore());
  }

  if (command === "search") {
    const query = parsed.positionals.slice(1).join(" ");
    const limitRaw = stringFlag(parsed, "limit");
    const limit = limitRaw ? Number(limitRaw) : undefined;
    return emitEnvelope(
      await client.search(query, {
        tag: stringFlag(parsed, "tag"),
        readOnly: boolFlag(parsed, "read-only", false),
        ...(limit && Number.isFinite(limit) ? { limit } : {}),
      }),
    );
  }

  if (command === "describe") {
    const target = parsed.positionals[1];
    if (!target) {
      return emitEnvelope(
        errorEnvelope(
          {
            code: "MISSING_OPERATION",
            disposition: "validation",
            message: "Usage: describe <operation>",
            retry: "after-correction",
          },
          { requestId, delivery: "not_started" },
        ),
      );
    }
    const resolved = options.commandAliases?.[target] ?? target;
    return emitEnvelope(await client.describe(resolved));
  }

  if (command === "events") {
    const response = await client.openEventStream({
      cursor: stringFlag(parsed, "cursor"),
      location,
      signal: options.signal,
    });
    if (!response.ok) {
      return emitEnvelope(
        errorEnvelope(
          {
            code: "EVENTS_STREAM_FAILED",
            disposition: "fault",
            message: `Event stream returned HTTP ${response.status}.`,
            retry: "refresh",
          },
          { requestId, delivery: "not_started" },
        ),
      );
    }
    const eventsEmitted = await streamSseAsNdjson(response, stdout);
    return Object.freeze({ exitCode: 0, eventsEmitted });
  }

  const operation = options.commandAliases?.[command] ?? command;
  const mode = parsed.flags.mode;
  if (mode !== undefined && mode !== "request" && mode !== "direct") {
    return emitEnvelope(invalidMode(requestId));
  }

  let input: JsonValue | undefined;
  const rawInputFlag = stringFlag(parsed, "input");
  if (rawInputFlag !== undefined) {
    try {
      input = JSON.parse(rawInputFlag) as JsonValue;
    } catch {
      return emitEnvelope(
        errorEnvelope(
          {
            code: "INVALID_INPUT_JSON",
            disposition: "validation",
            message: "`--input` must be valid JSON.",
            retry: "after-correction",
          },
          { requestId, delivery: "not_started" },
        ),
      );
    }
  }

  const flagInput: Record<string, JsonValue> = {};
  let hasFlagInput = false;
  for (const [key, value] of Object.entries(parsed.flags)) {
    if (RESERVED_CLI_FLAGS.has(key)) continue;
    flagInput[key] = coerceFlagValue(value);
    hasFlagInput = true;
  }

  if (hasFlagInput) {
    if (input && typeof input === "object" && !Array.isArray(input)) {
      input = { ...(input as JsonObject), ...flagInput };
    } else if (input === undefined) {
      input = flagInput;
    }
  }

  const envelope = await client.invoke(operation, input, {
    mode,
    requestId,
    location,
    signal: options.signal,
  }).catch((error: unknown) => {
    if (error instanceof HarnessInvocationError) return error.envelope;
    throw error;
  });
  return emitEnvelope(envelope);
}

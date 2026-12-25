import type { Writable } from "node:stream";
import type { HarnessEnvelope } from "../core/envelopes";

export type CliFormatOptions = Readonly<{
  json?: boolean;
  pretty?: boolean;
}>;

/**
 * Honest CLI exit codes: never returns 0 unless `envelope.ok === true`.
 * - `0`: ok (`committed` or `awaiting_confirmation`)
 * - `2`: policy deny or validation failure (caller can correct)
 * - `3`: stale ref / revision conflict (refresh and retry)
 * - `130`: explicit user rejection or cancellation (halt turn)
 * - `1`: fault, declared error, or unknown delivery
 */
export function exitCodeForEnvelope(envelope: HarnessEnvelope<unknown>): number {
  if (envelope.ok) return 0;
  switch (envelope.error.disposition) {
    case "user_reject":
    case "cancelled":
      return 130;
    case "policy_deny":
    case "validation":
      return 2;
    case "stale":
    case "conflict":
      return 3;
    case "declared_error":
    case "fault":
      return 1;
  }
}

export function formatCliEnvelope(
  envelope: HarnessEnvelope<unknown>,
  options: CliFormatOptions = {},
): string {
  if (options.json !== false) {
    return JSON.stringify(envelope, null, options.pretty ? 2 : undefined);
  }
  const warningLines =
    envelope.warnings?.map((warning) => `warning [${warning.code}]: ${warning.message}`) ?? [];
  if (envelope.ok) {
    const body =
      typeof envelope.value === "string"
        ? envelope.value
        : JSON.stringify(envelope.value, null, 2);
    return [`${envelope.delivery} · ${envelope.requestId}`, ...warningLines, body].join("\n");
  }
  const lines = [
    ...warningLines,
    `error [${envelope.error.code}] (${envelope.delivery} · ${envelope.requestId}): ${envelope.error.message}`,
  ];
  if (envelope.error.recovery) {
    lines.push(`recovery: ${envelope.error.recovery}`);
  }
  return lines.join("\n");
}

export function writeNdjsonLine(stream: Pick<Writable, "write">, value: unknown): void {
  stream.write(`${JSON.stringify(value)}\n`);
}

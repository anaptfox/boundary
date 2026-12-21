import { AdapterError } from "@foxworth/boundary/handoff";
import { normalizeJson, type JsonValue } from "@foxworth/boundary/program";

export function portableInput(interactionId: string, inputArity: 0 | 1, args: readonly unknown[]): JsonValue {
  if (args.length !== inputArity) {
    throw new AdapterError(
      "INVALID_DECLARATION",
      `${interactionId}.arguments`,
      inputArity === 0 ? "this interaction accepts no input" : "this interaction requires one input",
    );
  }
  try {
    return inputArity === 0 ? null : normalizeJson(args[0], `${interactionId}.input`);
  } catch (cause) {
    throw new AdapterError("SCHEMA_MISMATCH", `${interactionId}.input`, "input is not portable JSON", { cause });
  }
}

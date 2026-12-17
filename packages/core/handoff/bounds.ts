import { HandoffError, type HandoffDiagnosticCode } from "./errors";

/** Pure structural bounds enforced at Handoff admission before normalization. */
export interface HandoffLimits {
  readonly maxPayloadBytes: number;
  readonly maxJsonDepth: number;
  readonly maxContainerEntries: number;
  readonly maxStringLength: number;
  readonly maxTotalNodes: number;
}

export type HandoffLimitsInput =
  | Partial<HandoffLimits>
  | Readonly<{ limits?: Partial<HandoffLimits> }>;

export const DEFAULT_HANDOFF_LIMITS: HandoffLimits = Object.freeze({
  maxPayloadBytes: 262144,
  maxJsonDepth: 32,
  maxContainerEntries: 1000,
  maxStringLength: 65536,
  maxTotalNodes: 10000,
});

const LIMIT_KEYS = new Set<string>([
  "maxPayloadBytes",
  "maxJsonDepth",
  "maxContainerEntries",
  "maxStringLength",
  "maxTotalNodes",
]);
const validatedLimitsCache = new WeakSet<object>([DEFAULT_HANDOFF_LIMITS]);
const unpairedSurrogate = /[\ud800-\udfff]/u;
const arrayIndexPattern = /^(0|[1-9][0-9]*)$/u;

function invalidLimits(path: string, message: string): HandoffError {
  return new HandoffError("INVALID_HANDOFF_LIMITS", path, message);
}

function inspectPlainLimitsObject(value: unknown): readonly (string | symbol)[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidLimits("limits", "Handoff limits must be a plain object");
  }
  let prototype: object | null;
  let ownKeys: readonly (string | symbol)[];
  try {
    prototype = Object.getPrototypeOf(value) as object | null;
    ownKeys = Reflect.ownKeys(value);
  } catch {
    throw invalidLimits("limits", "Handoff limits could not be inspected");
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalidLimits("limits", "Handoff limits must be a plain object");
  }
  return ownKeys;
}

function readLimitProperty(value: object, key: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  } catch {
    throw invalidLimits(`limits.${key}`, "Handoff limit property could not be inspected");
  }
  if (!descriptor?.enumerable || !("value" in descriptor)) {
    throw invalidLimits(`limits.${key}`, "Handoff limit property must be an enumerable data property");
  }
  return descriptor.value;
}

/** Validate and freeze a complete HandoffLimits record, merging omitted fields from defaults. */
export function validateHandoffLimits(
  limits?: Partial<HandoffLimits>,
): HandoffLimits {
  if (limits === undefined) return DEFAULT_HANDOFF_LIMITS;
  if (limits !== null && typeof limits === "object" && validatedLimitsCache.has(limits)) {
    return limits as HandoffLimits;
  }
  const ownKeys = inspectPlainLimitsObject(limits);
  const resolved: Record<string, number> = {
    maxPayloadBytes: DEFAULT_HANDOFF_LIMITS.maxPayloadBytes,
    maxJsonDepth: DEFAULT_HANDOFF_LIMITS.maxJsonDepth,
    maxContainerEntries: DEFAULT_HANDOFF_LIMITS.maxContainerEntries,
    maxStringLength: DEFAULT_HANDOFF_LIMITS.maxStringLength,
    maxTotalNodes: DEFAULT_HANDOFF_LIMITS.maxTotalNodes,
  };
  for (const key of ownKeys) {
    if (typeof key !== "string" || !LIMIT_KEYS.has(key)) {
      throw invalidLimits(typeof key === "string" ? `limits.${key}` : "limits", "unexpected Handoff limit property");
    }
    const raw = readLimitProperty(limits as object, key);
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
      throw invalidLimits(`limits.${key}`, "Handoff limit must be a positive safe integer");
    }
    resolved[key] = raw;
  }
  const frozen = Object.freeze({
    maxPayloadBytes: resolved.maxPayloadBytes!,
    maxJsonDepth: resolved.maxJsonDepth!,
    maxContainerEntries: resolved.maxContainerEntries!,
    maxStringLength: resolved.maxStringLength!,
    maxTotalNodes: resolved.maxTotalNodes!,
  });
  validatedLimitsCache.add(frozen);
  return frozen;
}

/** Resolve either direct Partial<HandoffLimits> or `{ limits?: Partial<HandoffLimits> }`. */
export function resolveHandoffLimitsInput(input?: HandoffLimitsInput): HandoffLimits {
  if (input === undefined) return DEFAULT_HANDOFF_LIMITS;
  if (input !== null && typeof input === "object" && validatedLimitsCache.has(input)) {
    return input as HandoffLimits;
  }
  const ownKeys = inspectPlainLimitsObject(input);
  if (ownKeys.length === 1 && ownKeys[0] === "limits") {
    return validateHandoffLimits(
      readLimitProperty(input as object, "limits") as Partial<HandoffLimits> | undefined,
    );
  }
  return validateHandoffLimits(input as Partial<HandoffLimits>);
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

function jsonStringUtf8Bytes(value: string): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      if (
        code === 0x22 || code === 0x5c || code === 0x08 ||
        code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09
      ) {
        bytes += 2;
      } else {
        bytes += code < 0x20 ? 6 : 1;
      }
    } else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Reject oversized raw wire text or bytes before JSON.parse; returns exact UTF-8 byte length. */
export function guardRawWireBytes(
  raw: string | Uint8Array,
  limits: Partial<HandoffLimits> = DEFAULT_HANDOFF_LIMITS,
  path = "payload",
): number {
  const resolved = validateHandoffLimits(limits);
  if (typeof raw === "string") {
    // Sound fast reject: every UTF-16 code unit encodes to at least one UTF-8 byte.
    if (raw.length > resolved.maxPayloadBytes) {
      throw new HandoffError("PAYLOAD_TOO_LARGE", path, `wire payload exceeds maxPayloadBytes (${resolved.maxPayloadBytes})`);
    }
    const bytes = utf8ByteLength(raw);
    if (bytes > resolved.maxPayloadBytes) {
      throw new HandoffError("PAYLOAD_TOO_LARGE", path, `wire payload exceeds maxPayloadBytes (${resolved.maxPayloadBytes})`);
    }
    return bytes;
  }
  if (raw instanceof Uint8Array) {
    if (raw.byteLength > resolved.maxPayloadBytes) {
      throw new HandoffError("PAYLOAD_TOO_LARGE", path, `wire payload exceeds maxPayloadBytes (${resolved.maxPayloadBytes})`);
    }
    return raw.byteLength;
  }
  throw new HandoffError("INVALID_INVOCATION", path, "raw wire payload must be a string or Uint8Array");
}

function propertyPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

type GuardOptions = Readonly<{ path?: string; invalidCode?: HandoffDiagnosticCode }>;
type StackFrame =
  | Readonly<{ kind: "visit"; value: unknown; path: string; depth: number }>
  | Readonly<{ kind: "exit"; container: object }>;

function inspectPrototype(value: object, path: string, invalidCode: HandoffDiagnosticCode): object | null {
  try {
    return Object.getPrototypeOf(value) as object | null;
  } catch {
    throw new HandoffError(invalidCode, path, "object prototype could not be inspected");
  }
}

function inspectOwnKeys(value: object, path: string, invalidCode: HandoffDiagnosticCode): readonly (string | symbol)[] {
  try {
    return Reflect.ownKeys(value);
  } catch {
    throw new HandoffError(invalidCode, path, "object properties could not be inspected");
  }
}

function inspectDataValue(value: object, key: string, path: string, invalidCode: HandoffDiagnosticCode): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  } catch {
    // Missing and throwing descriptors report the same inspection error.
  }
  if (!descriptor) throw new HandoffError(invalidCode, path, "object property could not be inspected");
  if (!("value" in descriptor)) {
    throw new HandoffError(invalidCode, path, "JSON properties must be data properties, not getters or setters");
  }
  if (!descriptor.enumerable) throw new HandoffError(invalidCode, path, "JSON properties must be enumerable");
  return descriptor.value;
}

/**
 * Iteratively validate an untrusted payload against structural HandoffLimits
 * and normalizeJson's exact portable-JSON rejection set without call-stack recursion.
 * Returns the canonical JSON UTF-8 byte length of the validated payload.
 */
export function guardUntrustedPayload(
  value: unknown,
  limits: Partial<HandoffLimits> = DEFAULT_HANDOFF_LIMITS,
  pathOrOptions?: string | GuardOptions,
): number {
  const resolved = validateHandoffLimits(limits);
  const rootPath = typeof pathOrOptions === "string" ? pathOrOptions : (pathOrOptions?.path ?? "$");
  const invalidCode: HandoffDiagnosticCode =
    typeof pathOrOptions === "object" && pathOrOptions?.invalidCode !== undefined
      ? pathOrOptions.invalidCode
      : "INVALID_INVOCATION";

  const active = new WeakSet<object>();
  const stack: StackFrame[] = [{ kind: "visit", value, path: rootPath, depth: 0 }];
  let totalNodes = 0;
  let totalBytes = 0;

  const addBytes = (delta: number, path: string): void => {
    totalBytes += delta;
    if (totalBytes > resolved.maxPayloadBytes) {
      throw new HandoffError("PAYLOAD_TOO_LARGE", path, `payload exceeds maxPayloadBytes (${resolved.maxPayloadBytes})`);
    }
  };

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "exit") {
      active.delete(frame.container);
      continue;
    }

    const { value: current, path, depth } = frame;
    totalNodes += 1;
    if (totalNodes > resolved.maxTotalNodes) {
      throw new HandoffError("PAYLOAD_TOO_MANY_NODES", path, `payload exceeds maxTotalNodes (${resolved.maxTotalNodes})`);
    }
    if (current === null) {
      addBytes(4, path);
      continue;
    }
    if (typeof current === "boolean") {
      addBytes(current ? 4 : 5, path);
      continue;
    }
    if (typeof current === "string") {
      if (current.length > resolved.maxStringLength) {
        throw new HandoffError("PAYLOAD_STRING_TOO_LONG", path, `string exceeds maxStringLength (${resolved.maxStringLength})`);
      }
      if (unpairedSurrogate.test(current)) {
        throw new HandoffError(invalidCode, path, "strings must not contain an unpaired UTF-16 surrogate");
      }
      addBytes(jsonStringUtf8Bytes(current), path);
      continue;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new HandoffError(invalidCode, path, "JSON numbers must be finite");
      addBytes(String(current === 0 ? 0 : current).length, path);
      continue;
    }
    if (current === undefined) throw new HandoffError(invalidCode, path, "undefined is not a JSON value");
    if (typeof current !== "object") throw new HandoffError(invalidCode, path, `${typeof current} is not a JSON value`);
    if (active.has(current)) throw new HandoffError(invalidCode, path, "cyclic references are not JSON values");

    const nextDepth = depth + 1;
    if (nextDepth > resolved.maxJsonDepth) {
      throw new HandoffError("PAYLOAD_TOO_DEEP", path, `payload exceeds maxJsonDepth (${resolved.maxJsonDepth})`);
    }

    if (Array.isArray(current)) {
      if (inspectPrototype(current, path, invalidCode) !== Array.prototype) {
        throw new HandoffError(invalidCode, path, "JSON arrays must use the built-in Array prototype");
      }
      if (current.length > resolved.maxContainerEntries) {
        throw new HandoffError("PAYLOAD_CONTAINER_TOO_WIDE", path, `array exceeds maxContainerEntries (${resolved.maxContainerEntries})`);
      }
      const elementKeys = new Set<string>();
      for (const key of inspectOwnKeys(current, path, invalidCode)) {
        if (typeof key === "symbol") throw new HandoffError(invalidCode, path, "JSON arrays must not have symbol-keyed properties");
        if (key === "length") continue;
        if (!arrayIndexPattern.test(key) || Number(key) >= current.length) {
          throw new HandoffError(invalidCode, propertyPath(path, key), "JSON arrays must not have properties other than their elements");
        }
        elementKeys.add(key);
      }
      const items: Array<Readonly<{ value: unknown; path: string }>> = [];
      for (let index = 0; index < current.length; index += 1) {
        const itemPath = `${path}[${index}]`;
        if (!elementKeys.has(String(index))) throw new HandoffError(invalidCode, itemPath, "JSON arrays must not contain holes");
        items.push({ value: inspectDataValue(current, String(index), itemPath, invalidCode), path: itemPath });
      }
      addBytes(2 + (current.length > 1 ? current.length - 1 : 0), path);
      active.add(current);
      stack.push({ kind: "exit", container: current });
      for (let index = items.length - 1; index >= 0; index -= 1) {
        stack.push({ kind: "visit", value: items[index]!.value, path: items[index]!.path, depth: nextDepth });
      }
      continue;
    }

    const prototype = inspectPrototype(current, path, invalidCode);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new HandoffError(invalidCode, path, "JSON objects must be plain objects");
    }
    const ownKeys = inspectOwnKeys(current, path, invalidCode);
    if (ownKeys.length > resolved.maxContainerEntries) {
      throw new HandoffError("PAYLOAD_CONTAINER_TOO_WIDE", path, `object exceeds maxContainerEntries (${resolved.maxContainerEntries})`);
    }
    const entries: Array<Readonly<{ value: unknown; path: string }>> = [];
    for (const key of ownKeys) {
      if (typeof key === "symbol") throw new HandoffError(invalidCode, path, "JSON objects must not have symbol-keyed properties");
      const itemPath = propertyPath(path, key);
      if (key.length > resolved.maxStringLength) {
        throw new HandoffError("PAYLOAD_STRING_TOO_LONG", itemPath, `object key exceeds maxStringLength (${resolved.maxStringLength})`);
      }
      if (unpairedSurrogate.test(key)) {
        throw new HandoffError(invalidCode, itemPath, "strings must not contain an unpaired UTF-16 surrogate");
      }
      entries.push({ value: inspectDataValue(current, key, itemPath, invalidCode), path: itemPath });
      addBytes(jsonStringUtf8Bytes(key) + 1, itemPath);
    }
    addBytes(2 + (entries.length > 1 ? entries.length - 1 : 0), path);
    active.add(current);
    stack.push({ kind: "exit", container: current });
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      stack.push({ kind: "visit", value: entries[index]!.value, path: entries[index]!.path, depth: nextDepth });
    }
  }
  return totalBytes;
}

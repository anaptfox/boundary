import { BoundaryErrorBase } from "./errors";

import { OwnedJson } from "./owned-json";

export function isOwnedJson(value: object): boolean {
  return OwnedJson.has(value);
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export type JsonObject = { readonly [key: string]: JsonValue };
export type JsonArray = readonly JsonValue[];
export type JsonSchema = JsonObject;

export type Sha256Digest = `sha256:${string}`;
export type DomainHasher = (
  domain: string,
  value: JsonValue,
) => Sha256Digest;

/** Stable failures at Boundary's portable JSON seam. */
export type JsonDiagnosticCode =
  | "JSON_ACCESSOR_PROPERTY"
  | "JSON_ARRAY_HOLE"
  | "JSON_CYCLIC_REFERENCE"
  | "JSON_INSPECTION_FAILED"
  | "JSON_INVALID_UNICODE"
  | "JSON_NON_ENUMERABLE_PROPERTY"
  | "JSON_NON_FINITE_NUMBER"
  | "JSON_NON_PLAIN_OBJECT"
  | "JSON_SYMBOL_KEY"
  | "JSON_UNDEFINED"
  | "JSON_UNSUPPORTED_PROPERTY"
  | "JSON_UNSUPPORTED_TYPE"
  | "HASH_INVALID_DOMAIN"
  | "HASH_SHA256_UNAVAILABLE";

export class JsonError extends BoundaryErrorBase {
  declare readonly code: JsonDiagnosticCode;

  constructor(code: JsonDiagnosticCode, path: string, message: string) {
    super(code, path, message);
    this.name = "JsonError";
  }
}

const encoder = new TextEncoder();
// Unicode mode reads valid surrogate pairs as one supplementary code point.
const unpairedSurrogate = /[\ud800-\udfff]/u;

/** Compare strings by UTF-8 bytes, independent of locale and runtime. */
export function compareUtf8(left: string, right: string): number {
  if (left === right) return 0;
  const units = Math.min(left.length, right.length);
  for (let index = 0; index < units; index += 1) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a >= 0x80 || b >= 0x80) break;
    if (a !== b) return a - b;
  }
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function propertyPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function assertUnicodeScalarString(value: string, path: string): void {
  if (unpairedSurrogate.test(value)) {
    throw new JsonError(
      "JSON_INVALID_UNICODE",
      path,
      "strings must not contain an unpaired UTF-16 surrogate",
    );
  }
}

function prototypeOf(value: object, path: string): object | null {
  try {
    return Object.getPrototypeOf(value) as object | null;
  } catch {
    throw new JsonError(
      "JSON_INSPECTION_FAILED",
      path,
      "object prototype could not be inspected",
    );
  }
}

function ownKeys(value: object, path: string): readonly (string | symbol)[] {
  try {
    return Reflect.ownKeys(value);
  } catch {
    throw new JsonError(
      "JSON_INSPECTION_FAILED",
      path,
      "object properties could not be inspected",
    );
  }
}

function dataValue(value: object, key: string, path: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  } catch {
    // A missing descriptor and a failed inspection share the same diagnostic.
  }
  if (!descriptor) {
    throw new JsonError(
      "JSON_INSPECTION_FAILED",
      path,
      "object property could not be inspected",
    );
  }
  if (!("value" in descriptor)) {
    throw new JsonError(
      "JSON_ACCESSOR_PROPERTY",
      path,
      "JSON properties must be data properties, not getters or setters",
    );
  }
  if (!descriptor.enumerable) {
    throw new JsonError(
      "JSON_NON_ENUMERABLE_PROPERTY",
      path,
      "JSON properties must be enumerable",
    );
  }
  return descriptor.value;
}

// Both normalization and fresh copies must preserve "__proto__" as data.
function defineEntry(result: Record<string, JsonValue>, key: string, value: JsonValue): void {
  Object.defineProperty(result, key, { value, enumerable: true, configurable: false, writable: false });
}

function childDepth(value: JsonValue): number {
  return value !== null && typeof value === "object" ? OwnedJson.stringifyDepth(value) : 0;
}

function freezeArray(result: JsonValue[]): JsonArray {
  let depth = 0;
  for (const value of result) depth = Math.max(depth, childDepth(value));
  return OwnedJson.stamp(result, null, depth + 1);
}

const integerLike = /^(0|[1-9][0-9]*)$/u;

function freezeObject(result: Record<string, JsonValue>, keys: readonly string[]): JsonObject {
  let depth = 0;
  for (const key of keys) {
    if (integerLike.test(key)) return OwnedJson.stamp(result, keys, Infinity);
    depth = Math.max(depth, childDepth(result[key]!));
  }
  return OwnedJson.stamp(result, keys, depth + 1);
}

type NormalizeFrame =
  | { kind: "array"; source: readonly unknown[]; path: string; elementKeys: Set<string>; index: number; result: JsonValue[] }
  | { kind: "object"; source: object; path: string; sortedKeys: readonly string[]; index: number; result: Record<string, JsonValue> };

type CopyFrame =
  | { kind: "array"; source: JsonArray; index: number; result: JsonValue[] }
  | { kind: "object"; source: JsonObject; keys: readonly string[]; index: number; result: Record<string, JsonValue> };

type CanonicalFrame =
  | { kind: "array"; source: JsonArray; index: number }
  | { kind: "object"; source: JsonObject; keys: readonly string[]; index: number };

function prepareArrayFrame(value: readonly unknown[], path: string): NormalizeFrame {
  if (prototypeOf(value, path) !== Array.prototype) {
    throw new JsonError("JSON_NON_PLAIN_OBJECT", path, "JSON arrays must use the built-in Array prototype");
  }
  const elementKeys = new Set<string>();
  for (const key of ownKeys(value, path)) {
    if (typeof key === "symbol") {
      throw new JsonError("JSON_SYMBOL_KEY", path, "JSON arrays must not have symbol-keyed properties");
    }
    if (key === "length") continue;
    if (!/^(0|[1-9][0-9]*)$/u.test(key) || Number(key) >= value.length) {
      throw new JsonError("JSON_UNSUPPORTED_PROPERTY", propertyPath(path, key), "JSON arrays must not have properties other than their elements");
    }
    elementKeys.add(key);
  }
  return { kind: "array", source: value, path, elementKeys, index: 0, result: [] };
}

function prepareObjectFrame(value: object, path: string): NormalizeFrame {
  const prototype = prototypeOf(value, path);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new JsonError("JSON_NON_PLAIN_OBJECT", path, "JSON objects must be plain objects");
  }
  const keys: string[] = [];
  for (const key of ownKeys(value, path)) {
    if (typeof key === "symbol") {
      throw new JsonError("JSON_SYMBOL_KEY", path, "JSON objects must not have symbol-keyed properties");
    }
    assertUnicodeScalarString(key, propertyPath(path, key));
    keys.push(key);
  }
  return { kind: "object", source: value, path, sortedKeys: Object.freeze(keys.sort(compareUtf8)), index: 0, result: {} };
}

function attachChild(
  parent: NormalizeFrame | CopyFrame,
  child: JsonValue,
): void {
  if (parent.kind === "array") {
    parent.result.push(child);
  } else {
    const keys = "sortedKeys" in parent ? parent.sortedKeys : parent.keys;
    defineEntry(parent.result, keys[parent.index - 1]!, child);
  }
}

function createCopyFrame(value: JsonArray | JsonObject): CopyFrame {
  if (Array.isArray(value)) return { kind: "array", source: value, index: 0, result: [] };
  const object = value as JsonObject;
  return { kind: "object", source: object, keys: OwnedJson.keys(object), index: 0, result: {} };
}

/** Iteratively copy data proved by this module without changing fresh-copy semantics. */
function copyOwned(root: JsonValue): JsonValue {
  if (root === null || typeof root !== "object") return root;
  const stack: CopyFrame[] = [createCopyFrame(root)];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index < frame.source.length) {
        const item = frame.source[frame.index++]!;
        if (item !== null && typeof item === "object") stack.push(createCopyFrame(item));
        else frame.result.push(item);
        continue;
      }
      stack.pop();
      const frozen = OwnedJson.stamp(frame.result, null, OwnedJson.stringifyDepth(frame.source));
      if (stack.length === 0) return frozen;
      attachChild(stack[stack.length - 1]!, frozen);
    } else {
      if (frame.index < frame.keys.length) {
        const key = frame.keys[frame.index++]!;
        const item = frame.source[key]!;
        if (item !== null && typeof item === "object") stack.push(createCopyFrame(item));
        else defineEntry(frame.result, key, item);
        continue;
      }
      stack.pop();
      const frozen = OwnedJson.stamp(frame.result, frame.keys, OwnedJson.stringifyDepth(frame.source));
      if (stack.length === 0) return frozen;
      attachChild(stack[stack.length - 1]!, frozen);
    }
  }
  return root;
}

type EnterResult =
  | { readonly done: true; readonly value: JsonValue }
  | { readonly done: false };

function enterNormalize(
  value: unknown,
  path: string,
  active: WeakSet<object>,
  stack: NormalizeFrame[],
  reuseOwned: boolean,
): EnterResult {
  if (value === null || typeof value === "boolean") return { done: true, value };
  if (typeof value === "string") {
    assertUnicodeScalarString(value, path);
    return { done: true, value };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new JsonError("JSON_NON_FINITE_NUMBER", path, "JSON numbers must be finite");
    }
    return { done: true, value: value === 0 ? 0 : value };
  }
  if (value === undefined) throw new JsonError("JSON_UNDEFINED", path, "undefined is not a JSON value");
  if (typeof value !== "object") {
    throw new JsonError("JSON_UNSUPPORTED_TYPE", path, `${typeof value} is not a JSON value`);
  }
  if (OwnedJson.has(value)) return { done: true, value: reuseOwned ? value as JsonValue : copyOwned(value as JsonValue) };
  if (active.has(value)) {
    throw new JsonError("JSON_CYCLIC_REFERENCE", path, "cyclic references are not JSON values");
  }
  const frame = Array.isArray(value) ? prepareArrayFrame(value, path) : prepareObjectFrame(value, path);
  active.add(value);
  stack.push(frame);
  return { done: false };
}

/**
 * Validate, canonicalize, clone, and deeply freeze one portable JSON value.
 * Optional data is absent; explicit `undefined` is rejected.
 * Implemented iteratively with an explicit stack so deep graphs never overflow.
 */
export function normalizeJson(value: unknown, path = "$"): JsonValue {
  return normalize(value, path, false);
}

function normalize(value: unknown, path: string, reuseOwned: boolean): JsonValue {
  const active = new WeakSet<object>();
  const stack: NormalizeFrame[] = [];
  const root = enterNormalize(value, path, active, stack, reuseOwned);
  if (root.done) return root.value;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index < frame.source.length) {
        const index = frame.index++;
        const itemPath = `${frame.path}[${index}]`;
        if (!frame.elementKeys.has(String(index))) {
          throw new JsonError("JSON_ARRAY_HOLE", itemPath, "JSON arrays must not contain holes");
        }
        const item = dataValue(frame.source, String(index), itemPath);
        const entered = enterNormalize(item, itemPath, active, stack, reuseOwned);
        if (entered.done) frame.result.push(entered.value);
        continue;
      }
      stack.pop();
      active.delete(frame.source);
      const frozen = freezeArray(frame.result);
      if (stack.length === 0) return frozen;
      attachChild(stack[stack.length - 1]!, frozen);
    } else {
      if (frame.index < frame.sortedKeys.length) {
        const key = frame.sortedKeys[frame.index++]!;
        const itemPath = propertyPath(frame.path, key);
        const item = dataValue(frame.source, key, itemPath);
        const entered = enterNormalize(item, itemPath, active, stack, reuseOwned);
        if (entered.done) defineEntry(frame.result, key, entered.value);
        continue;
      }
      stack.pop();
      active.delete(frame.source);
      const frozen = freezeObject(frame.result, frame.sortedKeys);
      if (stack.length === 0) return frozen;
      attachChild(stack[stack.length - 1]!, frozen);
    }
  }
  throw new JsonError("JSON_INSPECTION_FAILED", path, "JSON normalization ended unexpectedly");
}

function canonicalPrimitive(value: JsonPrimitive): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  return JSON.stringify(value);
}

function pushCanonical(value: JsonValue, stack: CanonicalFrame[], out: string[]): void {
  if (value === null || typeof value !== "object") {
    out.push(canonicalPrimitive(value));
    return;
  }
  if (Array.isArray(value)) {
    out.push("[");
    stack.push({ kind: "array", source: value, index: 0 });
    return;
  }
  const object = value as JsonObject;
  out.push("{");
  stack.push({ kind: "object", source: object, keys: OwnedJson.keys(object), index: 0 });
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return canonicalPrimitive(value);
  // Keep deep values on the iterative walker even on engines with recursive stringify.
  if (OwnedJson.stringifyDepth(value) <= 64 && !("toJSON" in Array.prototype) && !("toJSON" in Object.prototype)) {
    return JSON.stringify(value);
  }
  const stack: CanonicalFrame[] = [];
  const out: string[] = [];
  pushCanonical(value, stack, out);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index < frame.source.length) {
        if (frame.index > 0) out.push(",");
        pushCanonical(frame.source[frame.index++]!, stack, out);
        continue;
      }
      stack.pop();
      out.push("]");
    } else {
      if (frame.index < frame.keys.length) {
        if (frame.index > 0) out.push(",");
        const key = frame.keys[frame.index++]!;
        out.push(`${JSON.stringify(key)}:`);
        pushCanonical(frame.source[key]!, stack, out);
        continue;
      }
      stack.pop();
      out.push("}");
    }
  }
  return out.join("");
}

/** Internal hash input. Unlike a public clone, this may share owned subtrees. */
export function snapshotForHash(value: unknown): JsonValue {
  return normalize(value, "$", true);
}

/** Stable JSON for identity and language-neutral conformance vectors. */
export function canonicalJson(value: JsonValue): string {
  const owned = value !== null && typeof value === "object" && OwnedJson.has(value);
  return canonical(owned ? value : snapshotForHash(value));
}

export function cloneJson<T extends JsonValue>(value: T, path = "$"): T {
  return normalizeJson(value, path) as T;
}

export function isSha256Digest(value: unknown): value is Sha256Digest {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
}

import { JsonError, canonicalJson, normalizeJson, type JsonValue } from "./json";

/** A structured, class-agnostic failure. Callers supply the matching error class. */
export type SnapshotFailure = { code: string; path: string; message: string };

type SnapshotOptions = {
  readonly path: string;
  readonly error: (failure: SnapshotFailure) => Error;
};

type ExactObjectOptions = SnapshotOptions & {
  /**
   * The exact expected key set, or `"discover"` to accept every own string
   * key the object actually has (still rejecting symbols, accessors, and
   * prototype pollution). Discover mode lets callers that must learn an
   * object's keys before validating them route the walk itself through this
   * kernel instead of pre-walking with `Reflect.ownKeys` and feeding the
   * discovered set back in, which degrades this check to accessor-only.
   */
  readonly keys: readonly string[] | "discover";
  readonly optionalKeys?: readonly string[];
};

function propertyPath(path: string, key: string): string {
  return `${path}.${key}`;
}

/**
 * Walk an own-enumerable-data-only object. Rejects accessors, symbols, extra
 * keys, and prototype pollution. `keys` are required (or `"discover"`);
 * `optionalKeys` may be absent but, if present, must be exact data properties
 * like every other key.
 */
export function exactObject(
  value: unknown,
  options: ExactObjectOptions,
): Record<string, unknown> {
  const { path, keys, error } = options;
  const discover = keys === "discover";
  const optionalKeys = options.optionalKeys ?? [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw error({
      code: "SNAPSHOT_NOT_OBJECT",
      path,
      message: "value must be a plain object",
    });
  }
  let prototype: object | null;
  let ownKeys: readonly (string | symbol)[];
  try {
    prototype = Object.getPrototypeOf(value) as object | null;
    ownKeys = Reflect.ownKeys(value);
  } catch {
    throw error({
      code: "SNAPSHOT_INSPECTION_FAILED",
      path,
      message: "object could not be inspected",
    });
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw error({
      code: "SNAPSHOT_NOT_OBJECT",
      path,
      message: "value must be a plain object",
    });
  }
  const allowed = discover ? undefined : new Set([...keys, ...optionalKeys]);
  const dataKeys: string[] = [];
  for (const key of ownKeys) {
    if (typeof key !== "string") {
      throw error({
        code: "SNAPSHOT_SYMBOL_KEY",
        path,
        message: "object must not have symbol-keyed properties",
      });
    }
    dataKeys.push(key);
    if (allowed !== undefined && !allowed.has(key)) {
      throw error({
        code: "SNAPSHOT_UNEXPECTED_KEY",
        path: propertyPath(path, key),
        message: `unexpected property: ${key}`,
      });
    }
  }
  if (!discover) {
    for (const key of keys) {
      if (!ownKeys.includes(key)) {
        throw error({
          code: "SNAPSHOT_MISSING_KEY",
          path: propertyPath(path, key),
          message: `required property is missing: ${key}`,
        });
      }
    }
  }
  const result: Record<string, unknown> = {};
  for (const key of dataKeys) {
    const keyPath = propertyPath(path, key);
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    } catch {
      throw error({
        code: "SNAPSHOT_INSPECTION_FAILED",
        path: keyPath,
        message: "property could not be inspected",
      });
    }
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw error({
        code: "SNAPSHOT_INVALID_PROPERTY",
        path: keyPath,
        message: "property must be an enumerable data property",
      });
    }
    // Object.defineProperty, not `result[key] = ...`: a plain assignment for
    // key "__proto__" hits Object.prototype's setter instead of creating an
    // own property, silently dropping the value and replacing the result's
    // prototype (prototype pollution).
    Object.defineProperty(result, key, {
      value: descriptor.value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

/**
 * Deep-copy a value into owned, frozen, plain JSON data. Throws the caller's error
 * on non-JSON shapes. Delegates to the workspace's one JSON walker so the
 * accessor/symbol/prototype rules stay in exactly one place.
 */
export function snapshotJson(
  value: unknown,
  options: SnapshotOptions,
): JsonValue {
  try {
    return normalizeJson(value, options.path);
  } catch (error) {
    if (error instanceof JsonError) {
      const prefix = `${error.code} at ${error.path}: `;
      throw options.error({
        code: error.code,
        path: error.path,
        message: error.message.startsWith(prefix)
          ? error.message.slice(prefix.length)
          : error.message,
      });
    }
    throw error;
  }
}

/** Structural JSON equality by canonical form. */
export function jsonEquals(a: JsonValue, b: JsonValue): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

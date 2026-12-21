import { compareUtf8, type JsonSchema, type JsonValue } from "./json";
import { ProgramError, type ProgramDiagnosticCode } from "./program-error";
import { isObject } from "./validation";

const segment = /^[A-Za-z0-9_-]+$/u;
const placeholder = /\{input\.([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\}/gu;
const scalarTypes = new Set(["string", "integer", "number", "boolean"]);

type FootprintErrorCode =
  | "INVALID_FOOTPRINT"
  | "INVALID_FOOTPRINT_PLACEHOLDER_SCHEMA"
  | "UNRESOLVED_FOOTPRINT_PLACEHOLDER";

function footprintError(code: FootprintErrorCode, path: string, message: string): ProgramError {
  return new ProgramError(code as ProgramDiagnosticCode, path, message);
}

export function validateFootprint(value: string, path = "footprint"): string {
  const invalid = () => footprintError(
    "INVALID_FOOTPRINT",
    path,
    "footprint must be trimmed text with valid {input.path} placeholders",
  );
  if (typeof value !== "string" || !value || value.trim() !== value) throw invalid();
  let cursor = 0;
  for (const match of value.matchAll(placeholder)) {
    const index = match.index!;
    const between = value.slice(cursor, index);
    if (/[{}]/u.test(between)) throw invalid();
    const pathValue = match[1]!;
    if (pathValue.split(".").some((part) => !segment.test(part))) throw invalid();
    cursor = index + match[0].length;
  }
  if (/[{}]/u.test(value.slice(cursor))) throw invalid();
  return value;
}

function isScalarLiteral(value: JsonValue): boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function isGuaranteedScalarSchema(schema: JsonSchema): boolean {
  if (typeof schema.type === "string") return scalarTypes.has(schema.type);
  if (schema.const !== undefined) return isScalarLiteral(schema.const);
  if (Array.isArray(schema.enum)) {
    return schema.enum.length > 0 && schema.enum.every(isScalarLiteral);
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.length > 0 && schema.anyOf.every((branch) => isObject(branch) && isGuaranteedScalarSchema(branch));
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.length > 0 && schema.oneOf.every((branch) => isObject(branch) && isGuaranteedScalarSchema(branch));
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.some((branch) => isObject(branch) && isGuaranteedScalarSchema(branch));
  }
  return false;
}

function guaranteesRequiredScalarPath(schema: JsonSchema, segments: readonly string[]): boolean {
  if (segments.length === 0) return isGuaranteedScalarSchema(schema);
  const [head, ...rest] = segments;
  if (
    schema.type === "object" &&
    Array.isArray(schema.required) &&
    schema.required.includes(head!) &&
    isObject(schema.properties) &&
    Object.hasOwn(schema.properties, head!) &&
    isObject(schema.properties[head!] as JsonValue) &&
    guaranteesRequiredScalarPath(schema.properties[head!] as JsonSchema, rest)
  ) {
    return true;
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.length > 0 && schema.anyOf.every((branch) => isObject(branch) && guaranteesRequiredScalarPath(branch, segments));
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.length > 0 && schema.oneOf.every((branch) => isObject(branch) && guaranteesRequiredScalarPath(branch, segments));
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.some((branch) => isObject(branch) && guaranteesRequiredScalarPath(branch, segments));
  }
  return false;
}

/**
 * Compile-time validation: every `{input.path}` placeholder in `templates`
 * must reference a required non-null scalar property in `inputSchema`.
 */
export function validateFootprintPlaceholders(
  templates: readonly string[],
  inputSchema: JsonSchema,
  path = "footprint",
): void {
  for (const template of templates) {
    validateFootprint(template, path);
    for (const match of template.matchAll(placeholder)) {
      const dotted = match[1]!;
      if (!guaranteesRequiredScalarPath(inputSchema, dotted.split("."))) {
        throw footprintError(
          "INVALID_FOOTPRINT_PLACEHOLDER_SCHEMA",
          path,
          `footprint placeholder {input.${dotted}} must reference a required scalar property in inputSchema`,
        );
      }
    }
  }
}

export function footprintSubsumes(expected: string, offered: string): boolean {
  if (expected === offered) return true;
  if (!expected.includes("{") && offered.startsWith(`${expected}:`)) return offered.length > expected.length + 1;
  if (expected.includes("{") && !/[{}]/u.test(offered)) {
    const pieces: string[] = [];
    let cursor = 0;
    for (const match of expected.matchAll(placeholder)) {
      pieces.push(expected.slice(cursor, match.index!), "([^:]+)");
      cursor = match.index! + match[0].length;
    }
    pieces.push(expected.slice(cursor));
    return new RegExp(`^${pieces.map((part, index) => index % 2 === 1 ? part : part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("")}$`, "u").test(offered);
  }
  return false;
}

/**
 * Resolve templated footprints against concrete invocation input.
 * Fails closed with `UNRESOLVED_FOOTPRINT_PLACEHOLDER` whenever any
 * placeholder cannot resolve to a non-empty scalar value.
 */
export function resolveFootprints(templates: readonly string[], input: JsonValue): readonly string[] {
  const resolved = templates.map((template) => {
    validateFootprint(template);
    return template.replace(placeholder, (_full, dotted: string) => {
      let current: JsonValue | undefined = input;
      for (const part of dotted.split(".")) {
        current =
          current !== null &&
          typeof current === "object" &&
          !Array.isArray(current) &&
          Object.hasOwn(current, part)
            ? (current as Record<string, JsonValue>)[part]
            : undefined;
      }
      if (
        (typeof current === "string" && current.length > 0) ||
        (typeof current === "number" && Number.isFinite(current)) ||
        typeof current === "boolean"
      ) {
        return String(current);
      }
      throw footprintError(
        "UNRESOLVED_FOOTPRINT_PLACEHOLDER",
        template,
        `footprint placeholder {input.${dotted}} could not be resolved to a non-empty scalar value`,
      );
    });
  });
  return Object.freeze([...new Set(resolved)].sort(compareUtf8));
}

function tryResolveObservationFootprints(
  templates: readonly string[],
  input: JsonValue,
): readonly string[] | undefined {
  if (!templates.some((value) => value.includes("{"))) return undefined;
  try {
    return resolveFootprints(templates, input);
  } catch (error) {
    if (error instanceof ProgramError && (error.code as string) === "UNRESOLVED_FOOTPRINT_PLACEHOLDER") {
      return undefined;
    }
    throw error;
  }
}

/** Resolve scoped observation fields only when the declaration uses templates. */
export function scopedObservationFootprints(
  reads: readonly string[],
  changes: readonly string[],
  input: JsonValue,
): Readonly<{ scopedReads?: readonly string[]; scopedChanges?: readonly string[] }> {
  const scopedReads = tryResolveObservationFootprints(reads, input);
  const scopedChanges = tryResolveObservationFootprints(changes, input);
  return Object.freeze({
    ...(scopedReads === undefined ? {} : { scopedReads }),
    ...(scopedChanges === undefined ? {} : { scopedChanges }),
  });
}

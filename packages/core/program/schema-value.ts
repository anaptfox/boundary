import { canonicalJson, normalizeJson, type JsonSchema, type JsonValue } from "./json";
import { jsonEquals } from "./snapshot";
import {
  hasValidatedSchema,
  isObject,
  propertyPath,
  validatePortableSchema,
  type SchemaValueIssue,
} from "./validation";

/** Closed vocabulary of portable JSON Schema validation rule tokens. */
export type SchemaValidationRule =
  | "type"
  | "const"
  | "enum"
  | "anyOf"
  | "oneOf"
  | "allOf"
  | "not"
  | "minimum"
  | "maximum"
  | "exclusiveMinimum"
  | "exclusiveMaximum"
  | "minLength"
  | "maxLength"
  | "pattern"
  | "minItems"
  | "maxItems"
  | "prefixItems"
  | "items"
  | "uniqueItems"
  | "required"
  | "propertyNames"
  | "additionalProperties"
  | "payloadTooLarge"
  | "payloadTooDeep"
  | "payloadContainerTooWide"
  | "payloadStringTooLong"
  | "payloadTooManyNodes";

/**
 * Host-facing validation diagnostic carrying the unredacted path and closed rule token.
 * `validateSchemaValue` always populates `rule`; it is optional in the type so
 * callers may append host-local `{ path, message }` diagnostics to the same array.
 */
export type SchemaValidationIssue = SchemaValueIssue & Readonly<{
  rule?: SchemaValidationRule;
}>;

/** Zero-payload telemetry projection of a schema validation failure. */
export type SanitizedSchemaIssue = Readonly<{
  schemaPath: string;
  rule: SchemaValidationRule;
}>;

type CompiledSchema = Readonly<{
  schema: JsonSchema;
  pattern: RegExp | undefined;
  properties: ReadonlyMap<string, CompiledSchema>;
  required: ReadonlySet<string>;
  anyOf: readonly CompiledSchema[] | undefined;
  oneOf: readonly CompiledSchema[] | undefined;
  allOf: readonly CompiledSchema[] | undefined;
  not: CompiledSchema | undefined;
  items: CompiledSchema | undefined;
  prefixItems: readonly CompiledSchema[] | undefined;
  propertyNames: CompiledSchema | undefined;
  additional: CompiledSchema | undefined;
}>;
const compiledSchemas = new WeakMap<object, CompiledSchema>();
const issueSchemaPaths = new WeakMap<
  SchemaValueIssue,
  Readonly<{ schema: JsonSchema; schemaPath: string }>
>();

function compile(schema: JsonSchema): CompiledSchema {
  const cached = compiledSchemas.get(schema);
  if (cached) return cached;
  const branch = (value: JsonValue | undefined) =>
    isObject(value as JsonValue) ? compile(value as JsonSchema) : undefined;
  const branches = (value: JsonValue | undefined) =>
    Array.isArray(value) ? value.map((item) => compile(item as JsonSchema)) : undefined;
  const compiled: CompiledSchema = Object.freeze({
    schema,
    pattern: typeof schema.pattern === "string" ? new RegExp(schema.pattern, "u") : undefined,
    properties: new Map(Object.entries(isObject(schema.properties as JsonValue) ? schema.properties! : {})
      .map(([name, value]) => [name, compile(value as JsonSchema)])),
    required: new Set(Array.isArray(schema.required) ? schema.required as string[] : []),
    anyOf: branches(schema.anyOf),
    oneOf: branches(schema.oneOf),
    allOf: branches(schema.allOf),
    not: branch(schema.not),
    items: branch(schema.items),
    prefixItems: branches(schema.prefixItems),
    propertyNames: branch(schema.propertyNames),
    additional: branch(schema.additionalProperties),
  });
  compiledSchemas.set(schema, compiled);
  return compiled;
}

function valueTypeMatches(type: string, value: JsonValue): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "string":
      return typeof value === "string";
    default:
      return false;
  }
}

// The tuple lets ScriptC 0.6 validate heterogeneous nested JSON without
// specializing the recursive validator to the first literal shape.
function valueIssues(
  compiled: CompiledSchema,
  rootSchema: JsonSchema,
  ...[value, path, schemaPath]: [value: JsonValue, path: string, schemaPath: string]
): SchemaValidationIssue[] {
  const { schema } = compiled;
  const issues: SchemaValidationIssue[] = [];
  const issue = (
    rule: SchemaValidationRule,
    message: string,
    issuePath = path,
    issueSchemaPath = schemaPath,
  ) => {
    const entry: SchemaValidationIssue = Object.freeze({ path: issuePath, message, rule });
    issueSchemaPaths.set(entry, Object.freeze({ schema: rootSchema, schemaPath: issueSchemaPath }));
    issues.push(entry);
  };

  if (typeof schema.type === "string" && !valueTypeMatches(schema.type, value)) {
    issue("type", `value must have JSON type ${schema.type}`);
    return issues;
  }
  if (schema.const !== undefined && !jsonEquals(schema.const, value)) {
    issue("const", "value must equal const");
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((candidate) => jsonEquals(candidate, value))
  ) {
    issue("enum", "value must be one of enum");
  }

  if (compiled.anyOf && !compiled.anyOf.some((candidate) => valueIssues(candidate, rootSchema, value, path, schemaPath).length === 0)) {
    issue("anyOf", "value must match at least one anyOf schema");
  }
  if (compiled.oneOf) {
    let matches = 0;
    for (const candidate of compiled.oneOf) {
      if (valueIssues(candidate, rootSchema, value, path, schemaPath).length === 0 && ++matches === 2) break;
    }
    if (matches !== 1) issue("oneOf", "value must match exactly one oneOf schema");
  }
  if (compiled.allOf) {
    for (const candidate of compiled.allOf) issues.push(...valueIssues(candidate, rootSchema, value, path, schemaPath));
  }
  if (compiled.not && valueIssues(compiled.not, rootSchema, value, path, schemaPath).length === 0) {
    issue("not", "value must not match the excluded schema");
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issue("minimum", `number must be at least ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issue("maximum", `number must be at most ${schema.maximum}`);
    }
    if (
      typeof schema.exclusiveMinimum === "number" &&
      value <= schema.exclusiveMinimum
    ) {
      issue("exclusiveMinimum", `number must be greater than ${schema.exclusiveMinimum}`);
    }
    if (
      typeof schema.exclusiveMaximum === "number" &&
      value >= schema.exclusiveMaximum
    ) {
      issue("exclusiveMaximum", `number must be less than ${schema.exclusiveMaximum}`);
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" || typeof schema.maxLength === "number") {
      let length = 0;
      for (const _ of value) length += 1;
      if (typeof schema.minLength === "number" && length < schema.minLength) {
        issue("minLength", `string must contain at least ${schema.minLength} code points`);
      }
      if (typeof schema.maxLength === "number" && length > schema.maxLength) {
        issue("maxLength", `string must contain at most ${schema.maxLength} code points`);
      }
    }
    const pattern = compiled.pattern;
    if (pattern && !pattern.test(value)) {
      issue("pattern", "string must match pattern");
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issue("minItems", `array must contain at least ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      issue("maxItems", `array must contain at most ${schema.maxItems} items`);
    }
    const prefix = compiled.prefixItems ?? [];
    const itemSchemaPath = `${schemaPath}[*]`;
    value.forEach((item, index) => {
      const itemPath = `${path}[${index}]`;
      const positional = prefix[index];
      if (positional) {
        issues.push(...valueIssues(positional, rootSchema, item, itemPath, itemSchemaPath));
      } else if (schema.items === false) {
        issue("items", "array item is not allowed after prefixItems", itemPath, itemSchemaPath);
      } else if (compiled.items) {
        issues.push(...valueIssues(compiled.items, rootSchema, item, itemPath, itemSchemaPath));
      }
    });
    if (schema.uniqueItems === true) {
      const seen = new Set<string>();
      value.forEach((item, index) => {
        const key = canonicalJson(item);
        if (seen.has(key)) {
          issue("uniqueItems", "array items must be unique", `${path}[${index}]`, itemSchemaPath);
        } else {
          seen.add(key);
        }
      });
    }
  }

  if (isObject(value)) {
    for (const name of compiled.required) {
      if (!Object.hasOwn(value, name)) {
        issue("required", "required property is missing", propertyPath(path, name), propertyPath(schemaPath, name));
      }
    }
    for (const [name, item] of Object.entries(value)) {
      const itemPath = propertyPath(path, name);
      const property = compiled.properties.get(name);
      const itemSchemaPath = property ? propertyPath(schemaPath, name) : `${schemaPath}.<additional>`;
      if (compiled.propertyNames && valueIssues(compiled.propertyNames, rootSchema, name, itemPath, itemSchemaPath).length > 0) {
        issue("propertyNames", "property name must match propertyNames", itemPath, itemSchemaPath);
      }
      if (property) {
        issues.push(...valueIssues(property, rootSchema, item, itemPath, itemSchemaPath));
        continue;
      }
      if (schema.additionalProperties === false) {
        issue("additionalProperties", "additional property is not allowed", itemPath, itemSchemaPath);
      } else if (compiled.additional) {
        issues.push(
          ...valueIssues(
            compiled.additional,
            rootSchema,
            item,
            itemPath,
            itemSchemaPath,
          ),
        );
      }
    }
  }

  return issues;
}

type PathSegment =
  | Readonly<{ kind: "index"; index: number | undefined }>
  | Readonly<{ kind: "property"; key: string }>;

function parseIssueSegments(rawPath: string): readonly PathSegment[] {
  const segments: PathSegment[] = [];
  let cursor = 0;
  while (cursor < rawPath.length && rawPath[cursor] !== "." && rawPath[cursor] !== "[") {
    cursor += 1;
  }
  while (cursor < rawPath.length) {
    if (rawPath[cursor] === ".") {
      cursor += 1;
      const start = cursor;
      while (cursor < rawPath.length && rawPath[cursor] !== "." && rawPath[cursor] !== "[") {
        cursor += 1;
      }
      if (cursor > start) segments.push({ kind: "property", key: rawPath.slice(start, cursor) });
    } else if (rawPath[cursor] === "[") {
      cursor += 1;
      if (rawPath[cursor] === '"') {
        let escaped = false;
        const start = cursor;
        cursor += 1;
        while (cursor < rawPath.length) {
          const ch = rawPath[cursor]!;
          cursor += 1;
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            break;
          }
        }
        const literal = rawPath.slice(start, cursor);
        if (rawPath[cursor] === "]") cursor += 1;
        try {
          const parsed = JSON.parse(literal);
          if (typeof parsed === "string") segments.push({ kind: "property", key: parsed });
        } catch {
          segments.push({ kind: "property", key: literal });
        }
      } else {
        const start = cursor;
        while (cursor < rawPath.length && rawPath[cursor] !== "]") cursor += 1;
        const token = rawPath.slice(start, cursor);
        if (rawPath[cursor] === "]") cursor += 1;
        if (token === "*") {
          segments.push({ kind: "index", index: undefined });
        } else if (/^(0|[1-9][0-9]*)$/u.test(token)) {
          segments.push({ kind: "index", index: Number(token) });
        } else {
          segments.push({ kind: "property", key: token });
        }
      }
    } else {
      cursor += 1;
    }
  }
  return segments;
}

function expandCombinators(nodes: readonly CompiledSchema[]): readonly CompiledSchema[] {
  const result: CompiledSchema[] = [];
  const seen = new Set<CompiledSchema>();
  const queue = [...nodes];
  while (queue.length > 0) {
    const node = queue.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    result.push(node);
    if (node.allOf) queue.push(...node.allOf);
    if (node.anyOf) queue.push(...node.anyOf);
    if (node.oneOf) queue.push(...node.oneOf);
  }
  return result;
}

/**
 * Project a schema validation issue onto a static, zero-payload schema path.
 * Only schema-declared property names survive; unknown/additional/record keys
 * become `.<additional>`, and array indices collapse to `[*]`.
 */
export function projectSanitizedSchemaPath(
  schema: JsonSchema,
  _value: JsonValue,
  issue: SchemaValueIssue,
): string {
  const owned = hasValidatedSchema(schema) ? schema : normalizeJson(schema, "schema") as JsonSchema;
  validatePortableSchema(owned);
  const cached = issueSchemaPaths.get(issue);
  if (cached && (cached.schema === owned || jsonEquals(cached.schema, owned))) {
    return cached.schemaPath;
  }
  const segments = parseIssueSegments(issue.path);
  let out = "$";
  let candidates: readonly CompiledSchema[] = [compile(owned)];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const expanded = expandCombinators(candidates);
    if (seg.kind === "index") {
      out = `${out}[*]`;
      const next: CompiledSchema[] = [];
      for (const node of expanded) {
        if (seg.index !== undefined && node.prefixItems?.[seg.index]) {
          next.push(node.prefixItems[seg.index]!);
        } else if (node.items) {
          next.push(node.items);
        } else if (seg.index === undefined && node.prefixItems) {
          next.push(...node.prefixItems);
        }
      }
      candidates = next;
    } else {
      const declaredChildren: CompiledSchema[] = [];
      let declaredRequired = false;
      for (const node of expanded) {
        const prop = node.properties.get(seg.key);
        if (prop) declaredChildren.push(prop);
        if (i === segments.length - 1 && node.required.has(seg.key)) declaredRequired = true;
      }
      if (declaredChildren.length > 0 || declaredRequired) {
        out = propertyPath(out, seg.key);
        candidates = declaredChildren;
      } else {
        out = `${out}.<additional>`;
        candidates = expanded.flatMap((node) => (node.additional ? [node.additional] : []));
      }
    }
  }
  return out;
}

/** Project one validation issue onto a zero-payload `{ schemaPath, rule }` token pair. */
export function projectSanitizedSchemaIssue(
  schema: JsonSchema,
  value: JsonValue,
  issue: SchemaValidationIssue,
): SanitizedSchemaIssue {
  return Object.freeze({
    schemaPath: projectSanitizedSchemaPath(schema, value, issue),
    rule: issue.rule ?? "type",
  });
}

/** Evaluate one already-normalized JSON value against the portable contract. */
export function validateSchemaValue(
  schema: JsonSchema,
  value: JsonValue,
  path = "value",
): readonly SchemaValidationIssue[] {
  const owned = hasValidatedSchema(schema) ? schema : normalizeJson(schema, "schema") as JsonSchema;
  validatePortableSchema(owned);
  return Object.freeze(valueIssues(compile(owned), owned, value, path, "$"));
}

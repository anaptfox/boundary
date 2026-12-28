import assert from "node:assert/strict";
import { validateProjectionBindingManifest } from "@foxworth/boundary/handoff";
import { jsonEquals, type JsonObject, type ProjectionBindingManifest } from "@foxworth/boundary/program";

const failures = "fails { std.sys.IoError, std.Malformed, std.io.TooLong, std.json.Bad, Uncertain }";
const reserved = new Set((
  "namespace priv fn struct enum const test requires ensures view mut move let if else " +
  "match loop for recur continue while return break region self Self true false"
).split(" "));

function identifier(value: unknown): string {
  assert(typeof value === "string" && /^[a-z][a-zA-Z0-9]*(_[a-z][a-zA-Z0-9]*)*$/.test(value),
    `unsupported Blood identifier ${JSON.stringify(value)}`);
  return value;
}

function claim(names: Set<string>, name: string) {
  assert(name.length <= 128, `Blood identifier exceeds 128 bytes: ${name}`);
  assert(!reserved.has(name), `reserved Blood identifier ${name}`);
  assert(!names.has(name), `Blood name collision for ${name}`);
  names.add(name);
  return name;
}

const pascal = (name: string) => name.split("_").map(word => word[0]!.toUpperCase() + word.slice(1)).join("");
const snake = (name: string) => name.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase());

function record(value: unknown, name: string): asserts value is JsonObject {
  assert(value && typeof value === "object" && !Array.isArray(value), `expected an object for ${name}`);
}

// Support the closed schema subset used by the two examples. Reject any keywords
// we cannot represent instead of silently turning a restricted field into a wider one.
function schemaTypes(declarations: string[]) {
  const names = new Set<string>();

  function enumeration(name: string, values: unknown) {
    assert(Array.isArray(values) && values.length > 0, `expected a nonempty enum for ${name}`);
    claim(names, name);
    const variants = new Set<string>();
    const lines = values.map(value => {
      const wire = identifier(value);
      return `    @std.Json(rename: "${wire}") ${claim(variants, pascal(wire))},`;
    });
    declarations.push(`@derive(std.Json)
pub enum ${name} {
${lines.join("\n")}
}`);
    return name;
  }

  function type(schema: unknown, name: string, input = false): string {
    record(schema, name);
    const exact = (expected: JsonObject) => {
      assert(jsonEquals(schema, expected), `unsupported schema for ${name}`);
    };
    switch (schema.type) {
      case "boolean":
        exact({ type: "boolean" });
        return "bool";
      case "string":
        if (schema.enum !== undefined) {
          exact({ type: "string", enum: schema.enum });
          return enumeration(name, schema.enum);
        }
        // The host checks the Todo title's nonempty constraint before dispatch.
        exact(input && schema.minLength === 1 ? { type: "string", minLength: 1 } : { type: "string" });
        return "str";
      case "array":
        record(schema.items, name + "Item");
        exact({ type: "array", items: schema.items });
        return `Vec<${type(schema.items, name + "Item", input)}>`;
      case "object": {
        const { properties, required } = schema;
        record(properties, name);
        const keys = Object.keys(properties).sort();
        assert(keys.length && Array.isArray(required), `expected required fields for ${name}`);
        exact({ type: "object", additionalProperties: false, properties, required });
        assert.deepEqual([...required].sort(), keys, `optional fields are unsupported in ${name}`);
        claim(names, name);
        const fields = new Set<string>();
        const lines = keys.map(key => {
          const field = claim(fields, snake(identifier(key)));
          const fieldType = type(properties[key], name + pascal(key), input);
          return `    @std.Json(rename: "${key}") pub ${field}: ${fieldType},`;
        });
        declarations.push(`@derive(std.Json)
@std.Json(deny_unknown_fields)
pub struct ${name} {
${lines.join("\n")}
}`);
        return name;
      }
      default: throw new Error(`unsupported schema for ${name}`);
    }
  }

  function declaredErrors(schema: JsonObject) {
    const { oneOf } = schema;
    assert(Array.isArray(oneOf) && oneOf.length > 0 && jsonEquals(schema, { oneOf }),
      "expected a declared-error union");
    let details: JsonObject | undefined;
    const codes = oneOf.map(variant => {
      record(variant, "declared error");
      record(variant.properties, "error properties");
      record(variant.properties.code, "error code");
      record(variant.properties.details, "error details");
      details ??= variant.properties.details;
      const code = identifier(variant.properties.code.const);
      assert(jsonEquals(variant, {
        type: "object", additionalProperties: false, required: ["code", "details"],
        properties: { code: { const: code }, details },
      }), "declared errors must share one closed details schema");
      return code;
    });
    enumeration("DomainCode", codes);
    assert(type(details, "ErrorDetails") === "ErrorDetails", "expected a named error details type");
  }
  return { type, declaredErrors };
}

// A request can produce a proposal, never a direct success or declared error.
// The enum encodes that distinction. Transport failures travel via 'fails'.
function resultType(request: boolean, errors: boolean) {
  const variants = request
    ? ['    @std.Json(rename: "proposed") Proposed { proposal: T },']
    : ['    @std.Json(rename: "returned") Returned { value: T },'];
  const checks = request
    ? ['        .Proposed { .. } => reply.certainty == "not-started",']
    : ['        .Returned { .. } => reply.certainty == "completed",'];
  if (errors) {
    variants.push('    @std.Json(rename: "declared-error") Declared { code: DomainCode, details: ErrorDetails },');
    checks.push('        .Declared { .. } => reply.certainty == "completed",');
  }
  return `@derive(std.Json)
@std.Json(tag: "kind", deny_unknown_fields)
pub enum ResultKind<T> {
${variants.join("\n")}
    @std.Json(rename: "denied") Denied { code: str },
    @std.Json(rename: "fault") Fault { cause: str, @std.Json(omit_empty) issues: Option<Vec<boundary.Issue>> },
}

fn valid_result<T>(reply: boundary.Reply<ResultKind<T>>) -> bool {
    match reply.result {
${checks.join("\n")}
        .Denied { code } => boundary.legal_denial(reply.certainty, code),
        .Fault { cause, issues } => boundary.legal_fault(selected_mode(), cause, reply.certainty) &&
            boundary.legal_issues(cause, issues),
    }
}`;
}

/** Generate a service for a reviewed v1 Binding. Its issuer must be trusted separately. */
export function generate(source: ProjectionBindingManifest): string {
  const { interactions, expectedProgram } = validateProjectionBindingManifest(source);
  assert(interactions.length > 0, "cannot generate an empty Blood service");
  const { mode, request } = interactions[0]!;
  if (request) {
    assert(interactions.length === 1 && jsonEquals(request.previewSchema, { type: "string" }),
      "request mode requires one interaction with a string preview");
  }

  const declarations = [
    "// Generated from a checked Boundary projection. Review contract changes before regenerating.\nnamespace actions",
    `fn selected_mode() -> str { "${mode}" }`,
    `fn expected_control() -> str { "${request?.controlDigest ?? ""}" }`,
  ];
  const schemas = schemaTypes(declarations);
  const contracts = new Map(expectedProgram.interactions.map(({ contract }) => [contract.id, contract]));
  const errors = expectedProgram.interactions[0]!.contract.errorSchema;
  if (!request && errors) schemas.declaredErrors(errors);
  declarations.push(resultType(!!request, !request && !!errors));

  const names = new Set<string>();
  const methods: string[] = [];
  const layer: string[] = [];
  const dispatch: string[] = [];
  for (const entry of interactions) {
    const { alias, interactionId: id, expectedContractDigest: digest } = entry;
    assert(entry.mode === mode, "the Blood service must use one mode");
    assert(entry.actualContractDigest === digest, `the Blood caller requires an exact contract for ${id}`);
    const contract = contracts.get(id)!;
    assert(jsonEquals(errors ?? null, contract.errorSchema ?? null), "inconsistent declared-error schemas");
    const method = claim(names, (request ? "request_" : "") + snake(identifier(alias)));
    const name = pascal(alias);
    const input = entry.inputArity ? schemas.type(contract.inputSchema, name + "Input", true) : undefined;
    if (!input) assert(jsonEquals(contract.inputSchema, { type: "null" }), `expected null input for ${id}`);
    const output = request ? "str" : schemas.type(contract.outputSchema, name + "Output");
    const signature = `fn ${method}(${input ? "input: " + input : ""}) -> boundary.Reply<ResultKind<${output}>> ${failures}`;
    const argument = input ? `std.json.decode<${input}>(std.json.encode(cmd.input))?` : "";
    const value = input ? "std.json.decode<std.json.Value>(std.json.encode(input))?" : "std.json.Value.Null";
    methods.push("    " + signature);
    layer.push(`    ${signature} {
        exchange<${output}>("${id}", "${digest}", ${value})?
    }`);
    dispatch.push(`    if cmd.method == "${id}" {`);
    if (!input) dispatch.push('        if !(cmd.input is .Null) { fail std.sys.io(.Invalid, "zero-input") }');
    dispatch.push(`        return std.json.encode(Actions.${method}(${argument})?)`, "    }");
  }
  declarations.push(
    `pub service Actions {\n${methods.join("\n")}\n}`,
    `layer Wire: Actions needs { std.sys.Stdio } {\n${layer.join("\n")}\n}`,
    `fn dispatch(cmd: Command) -> str needs { Actions } ${failures} {
${dispatch.join("\n")}
    fail std.sys.io(.Invalid, "unselected")
}`,
  );
  return declarations.join("\n\n") + "\n";
}

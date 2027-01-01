// Blood v0.0.19 (2d107f137191b2c89b36998034017627a48fbf34):
// std/json/doc_tests.blood:440-466 and std/json/framer_tests.blood:343-349 distinguish
// strict surrogate checks from ordinary decoding. Decode the original number text
// (std/json/value_tests.blood:10-72) and order keys by UTF-8 (std/sort_tests.blood:87-100).
// std/crypto/sha256_tests.blood:168-219 covers the one-shot hash and hexadecimal output.
// pkg/regex/compile_options_tests.blood:21-40,72-80
// and std/text_tests.blood:1332-1335 inform bounded pattern and code point checks.
// Feed only input contracts and events to Blood. Expected decisions stay here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { canonicalJson, digestInteractionContract } from "@foxworth/boundary/program";
import restrictions from "../../../conformance/v1/binding-restriction.json" with { type: "json" };
import compatibility from "../../../conformance/v1/contract-compatibility.json" with { type: "json" };
import traits from "../../../conformance/v1/contract-traits.json" with { type: "json" };
import collections from "../../../conformance/v1/portable-collections.json" with { type: "json" };
import paths from "../../../conformance/v1/schema-path-sanitization.json" with { type: "json" };
import values from "../../../conformance/v1/schema-values.json" with { type: "json" };
import footprints from "../../../conformance/v1/scoped-footprints.json" with { type: "json" };
import faults from "../../../conformance/v1/fault-legality.json" with { type: "json" };
import lifecycle from "../../../conformance/v1/host-lifecycle.json" with { type: "json" };
import identity from "../../../conformance/v1/program.json" with { type: "json" };
import { nativeTodo } from "../../../typescript/cross-language/native.ts";
import { checkPatternValues, compareWithTypeScript } from "./differential.ts";

function send(input: string) {
  return execFileSync(process.argv[2], [], { encoding: "utf8", timeout: 5000, input });
}

function run(op: string, value: unknown) {
  return send(JSON.stringify({ op, value }));
}

function checkIdentity() {
  assert(identity.canonical.length > 0);
  for (const row of identity.canonical) {
    assert.equal(run("canon", row.value), row.canonical, row.name);
  }
  // JSON.stringify would normalize these spellings before Blood sees them.
  assert.equal(send('{"op":"canon","value":{"b":[2,1.0],"a":-0.0}}'), '{"a":0,"b":[2,1]}');
  const samples = [
    1.125, 1e-6, 1e-7, 1e16, -1e20, Number("1.1234567890123457e17"), Number.MIN_VALUE,
    Number.MAX_VALUE, Number.MAX_SAFE_INTEGER + 1, -0, -2.2250738585072014e-308,
  ];
  assert.equal(run("canon", samples), canonicalJson(samples));
  assert.equal(send('{"op":"canon","value":1e400}'), "unsupported");
  assert.equal(send('{"op":"canon","value":{"a":1,"a":2}}'), "unsupported");
  assert.equal(run("canon", "\ud800"), "unsupported");

  // The BMP key sorts before the supplementary key in UTF-8, after it in UTF-16.
  const keys = { "\u{10000}": 1, "\ue000": 2, "é": 3, "z": 4 };
  assert.equal(run("canon", keys), canonicalJson(keys));
  const scientific: string[] = [];
  for (let exponent = 21; exponent <= 99; exponent++) {
    for (let digit = 1; digit <= 9; digit++) scientific.push(digit + "e+" + exponent);
  }
  assert.equal(send('{"op":"canon","value":[' + scientific.join(",") + "]}"), canonicalJson(scientific.map(Number)));

  assert.equal(identity.contracts.length, 1);
  assert.equal(identity.programs.length, 1);
  const [row] = identity.contracts;
  const [program] = identity.programs;
  assert.deepEqual(program.contracts, [row.name]);
  const [body, digest, programDigest] = run("identity", row.contract).split("\n");
  assert.equal(body, row.identityCanonical);
  assert.equal("[" + body + "]", program.identityCanonical);
  assert.equal(digest, row.contractDigest);
  assert.equal(programDigest, program.programDigest);
  assert.equal(run("identity", { ...row.contract, extra: true }), "unsupported");
}

async function checkProgram() {
  const { compiled: { program } } = await nativeTodo();
  const contracts = program.interactions.map(entry => entry.contract);
  const digests = [...program.interactions.map(entry => entry.contractDigest), program.programDigest];
  assert.equal(contracts.length, 7);
  const reversed = contracts.toReversed();
  assert.deepEqual(JSON.parse(run("normalized-program", reversed)), digests);
  assert.equal(run("normalized-program", [...reversed, contracts[0]]), "unsupported");
  for (const invalid of [null, {}, { ...contracts[0], id: "" }, { ...contracts[0], reads: ["z", "a"] }]) {
    assert.equal(run("normalized-program", [invalid]), "unsupported");
  }

  const rename = contracts.find(contract => contract.id === "todos.rename");
  assert(rename);
  const withTraits = { ...rename, idempotencyKey: "id", compensates: "todos.create" };
  assert.equal(run("identity", withTraits).split("\n")[1], digestInteractionContract(withTraits));
  assert.equal(run("identity", { ...rename, idempotencyKey: "request..id" }), "unsupported");
  assert.equal(run("identity", { ...rename, compensates: rename.id }), "unsupported");

  // An extra read changes one contract and the program that contains it.
  const changed = JSON.parse(run("normalized-program", [
    { ...contracts[0], reads: ["audit", "todos"] }, ...contracts.slice(1),
  ]));
  assert.equal(changed.length, digests.length);
  assert.notEqual(changed[0], digests[0]);
  assert.deepEqual(changed.slice(1, -1), digests.slice(1, -1));
  assert.notEqual(changed.at(-1), digests.at(-1));
  console.log("Blood matched the canonical identities and all seven Todo contracts");
}

function checkCompatibility() {
  const { defaults, cases } = compatibility;
  assert.equal(cases.length, 72);
  assert.equal(new Set(cases.map(row => row.name)).size, cases.length);
  for (const row of cases) {
    const expected = { ...defaults, ...row.expected };
    const offered = { ...defaults, ...row.offered };
    assert.equal(run("compat", { expected, offered }), String(row.compatible), row.name);
  }

  // Identical unsupported shapes must fail the profile check before equality.
  const unsupported = [
    { oneOf: [] }, { anyOf: [{ type: "float" }] }, { allOf: [false] },
    { prefixItems: [] }, { items: true }, { items: { not: {} } },
    { additionalProperties: 5 }, { propertyNames: { pattern: "[" } },
    { minItems: -1 }, { maxItems: 1, minItems: 2 }, { minLength: 4, maxLength: 2 },
    { required: ["field", "field"] }, { enum: [] }, { enum: ["x", "x"] },
  ];
  for (const outputSchema of unsupported) {
    const contract = { ...defaults, outputSchema };
    const reply = run("compat", { expected: contract, offered: contract });
    assert.equal(reply, "unsupported", JSON.stringify(outputSchema));
  }
  for (const outputSchema of [
    { minItems: 0.5 }, { maxLength: -1 }, { pattern: "a{4,2}" }, { pattern: "a{,3}" },
    { not: { type: "unknown" } }, { anyOf: [{}, { items: true }] },
    { properties: { id: { multipleOf: 2 } } }, { propertyNames: { pattern: "(?=x" } },
  ]) {
    const invalid = { ...defaults, outputSchema };
    for (const [expected, offered] of [[invalid, invalid], [defaults, invalid], [invalid, defaults]]) {
      assert.equal(run("checked-compat", { expected, offered }), "false", JSON.stringify(outputSchema));
    }
  }
  const ahead = { ...defaults, outputSchema: { propertyNames: { pattern: "(?=x)" } } };
  assert.equal(run("checked-compat", { expected: ahead, offered: ahead }), "true");
  const scoped = { ...defaults, reads: ["{input.title}"] };
  assert.equal(run("compat", { expected: defaults, offered: scoped }), "unsupported");
  console.log(
    "Blood matched", cases.length, "compatibility cases and rejected", unsupported.length, "unsupported schemas",
  );
}

function checkPortableCore() {
  for (const { schema, input, expected, name } of paths.cases) {
    assert.deepEqual(JSON.parse(run("issue", { schema, input })), expected, name);
  }
  assert.deepEqual(JSON.parse(run("issue", {
    schema: { propertyNames: { pattern: "^[a-z]+$" } }, input: { SECRET_BAD_KEY: 1 },
  })), { schemaPath: "$.<additional>", rule: "propertyNames" });
  assert.equal(run("issue", { schema: { type: "integer" }, input: 1 }), "null");
  for (const row of values.cases) {
    // Preserve each original number token, including negative zero and exponents.
    const request = `{"op":"value","value":{"schema":${row.schemaJson},"value":${row.valueJson}}}`;
    assert.equal(send(request), String(row.accepted), row.name);
  }
  for (const row of values.refusedSchemas) {
    assert.equal(send(`{"op":"schema","value":${row.schemaJson}}`), "false", row.name);
  }
  for (const { schema, values, name } of collections.cases) {
    assert.equal(run("schema", schema), "true", name);
    for (const { value, valid } of values) assert.equal(run("value", { schema, value }), String(valid), name);
  }
  for (const schema of collections.invalid) assert.equal(run("schema", schema), "false");
  for (const { contract, canonical, digest } of traits.digests) {
    assert.deepEqual(run("identity", contract).split("\n").slice(0, 2), [canonical, digest]);
  }
  const { defaults } = compatibility;
  for (const row of [...compatibility.cases, ...traits.compatibility]) {
    const expected = { ...defaults, ...row.expected };
    const offered = { ...defaults, ...row.offered };
    assert.equal(run("checked-compat", { expected, offered }), String(row.compatible), row.name);
  }
  for (const template of footprints.valid) assert.equal(run("footprint", template), "true", template);
  for (const template of footprints.invalid) assert.equal(run("footprint", template), "false", template);
  for (const { expected, offered, subsumes } of footprints.subsumption) {
    assert.equal(run("subsumes", { expected, offered }), String(subsumes));
  }
  for (const { templates, input, expectedResolved } of footprints.resolution) {
    assert.deepEqual(JSON.parse(run("resolve", { templates, input })), expectedResolved);
  }
  for (const { name, templates, input } of footprints.resolutionErrors) {
    assert.equal(run("resolve", { templates, input }), "unsupported", name);
  }
  for (const { name, templates, inputSchema, valid } of footprints.compilePlaceholderChecks) {
    const reply = run("identity", { ...defaults, inputSchema, reads: templates });
    assert.equal(reply !== "unsupported", valid, name);
  }
  console.log("Blood's production API matched schema values, redacted paths, collections, compatibility, traits and scoped footprints");
}

function checkLifecycle() {
  const { compatibleActual, interaction, artifacts, outcomes, nativeDispatchOutcomes } = lifecycle;
  const [{ contract }] = artifacts.installation.program.interactions;
  const actual = { ...contract, inputSchema: compatibleActual.inputSchema };
  for (const [value, reference] of [[contract, interaction], [actual, compatibleActual]] as const) {
    const [, digest, programDigest] = run("identity", value).split("\n");
    assert.equal(digest, reference.contractDigest);
    assert.equal(programDigest, reference.programDigest);
  }
  // An implementation accepts an extra optional input. Test both directions.
  for (const [expected, offered, decision] of [
    [contract, actual, compatibleActual.expectedToActual],
    [actual, contract, compatibleActual.actualToExpected],
  ] as const) {
    assert(decision === "compatible" || decision === "incompatible");
    assert.equal(run("compat", { expected, offered }), String(decision === "compatible"));
  }

  const events: Record<string, string> = {
    "native-returned": "return",
    "native-denied": "deny",
    "native-declared-error": "declared-error",
    "native-not-started": "not-started",
    "native-not-completed": "not-completed",
    "native-unknown": "unknown",
  };
  assert.equal(outcomes.length + nativeDispatchOutcomes.length, 10);
  for (const row of [...outcomes, ...nativeDispatchOutcomes]) {
    const mode = "mode" in row ? row.mode : "direct";
    const event = "behavior" in row ? row.behavior : events[row.name];
    assert.equal(run("settle", { mode, event }), row.certainty + "/" + row.resultKind, row.name);
  }
  assert.equal(run("settle", { mode: "request", event: "declared-error" }), "unsupported");
}

function checkRestrictions() {
  const { interaction, compatibleActual } = lifecycle;
  const parent = {
    id: interaction.id, contract: interaction.contractDigest, alias: interaction.alias, modes: ["direct"],
  };
  const candidates: Record<string, unknown> = {
    none: parent,
    alias: { ...parent, alias: "rename" },
    interaction: { ...parent, id: "todos.hidden" },
    contract: { ...parent, contract: compatibleActual.contractDigest },
    mode: { ...parent, modes: ["request"] },
    empty: [],
  };
  assert.equal(restrictions.subset.length, 6);
  for (const row of restrictions.subset) {
    const child = candidates[row.difference];
    assert(child, row.difference);
    const result = run("subset", { parent, child, revoked: false });
    assert.equal(result, row.reason ?? row.status, row.name);
  }
  assert.equal(run("subset", { parent, child: [], revoked: true }), "revoked");
  assert.equal(restrictions.admission.length, 4);
  for (const row of restrictions.admission) {
    const calls = run("admit", { parent: row.parent, additional: row.additional }).split(",");
    assert.deepEqual(calls, [...row.calls, ...Array(row.dispatches).fill("dispatch")], row.name);
  }
  assert.equal(run("admit", { parent: "allow", additional: "missing" }), "unsupported");
}

function checkFaults() {
  const certainties = ["not-started", "not-completed", "completed", "unknown"];
  assert.equal(faults.cases.length, 10);
  assert.equal(new Set(faults.cases.map(row => row.cause)).size, faults.cases.length);
  for (const row of faults.cases) {
    for (const mode of ["direct", "request"] as const) {
      const legal = certainties.filter(certainty => {
        const result = run("fault", { mode, cause: row.cause, certainty });
        assert(result === "true" || result === "false", row.cause);
        return result === "true";
      });
      assert.deepEqual(legal, row[mode], mode + " " + row.cause);
    }
  }
  console.log("Blood matched the reviewed lifecycle and restriction cases and all 80 fault decisions");
}

for (const vector of [identity, lifecycle, restrictions, compatibility, faults, collections, values, traits, footprints, paths]) assert.equal(vector.version, 1);
checkIdentity();
await checkProgram();
checkCompatibility();
checkPortableCore();
checkLifecycle();
checkRestrictions();
checkFaults();
compareWithTypeScript("compat", run);
compareWithTypeScript("checked-compat", run);
checkPatternValues(run);

import { createHandoffInvocation } from "@foxworth/boundary/handoff";
import { binding, quote } from "./shop.ts";

// Embed the checked identity of this one direct operation in the native host.
// The build uses only our fixed declaration. No wire input enters Blood source.
export async function generateShopBinding(): Promise<string> {
  const { manifest } = binding;
  const invocation = await createHandoffInvocation(manifest, quote.interactionId, "direct", { quantity: 1 });
  const fields = Object.entries(invocation)
    .filter(([key]) => key !== "input")
    .map(([key, value]) => ({
      name: key.replace(/[A-Z]/g, c => "_" + c.toLowerCase()),
      type: typeof value === "number" ? "u64" : "str",
      literal: JSON.stringify(value),
    }));
  const declaration = fields.map(f => `    ${f.name}: ${f.type},`).join("\n");
  const match = fields.map(f => `x.${f.name} == ${f.literal}`).join(" &&\n        ");
  const values = fields.map(f => `        ${f.name}: ${f.literal},`).join("\n");
  const json = JSON.stringify(manifest);
  if (json.includes("$")) throw new Error("Blood string interpolation is unsupported in shop metadata");

  return `namespace shop

fn manifest() -> str { ${JSON.stringify(json)} }

@derive(std.Json)
@std.Json(deny_unknown_fields, rename_all: "camelCase")
struct Invocation {
${declaration}
    @std.Json(raw: true) input: str,
}

fn matches_binding(x: Invocation) -> bool {
    ${match}
}

@derive(std.Json)
@std.Json(rename_all: "camelCase")
struct Reply {
${declaration}
    certainty: str,
    result: Effect,
}

fn outcome(certainty: str, move result: Effect) -> str {
    let reply = Reply {
${values}
        certainty: certainty.clone(),
        result,
    }
    std.json.encode(reply)
}
`;
}

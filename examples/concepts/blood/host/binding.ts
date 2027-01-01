import { createHandoffInvocation } from "@foxworth/boundary/handoff";
import { binding, quote } from "./shop.ts";

// Only embed trusted configuration. The Blood library owns the wire format.
export async function generateShopBinding(): Promise<string> {
  const { manifest } = binding;
  const invocation = await createHandoffInvocation(manifest, quote.interactionId, "direct", { quantity: 1 });
  const json = JSON.stringify(manifest);
  if (json.includes("$")) throw new Error("Blood string interpolation is unsupported in shop metadata");
  const values = Object.entries(invocation)
    .filter(([key]) => key !== "input")
    .map(([key, value]) => `        ${key.replace(/[A-Z]/g, c => "_" + c.toLowerCase())}: ${JSON.stringify(value)},`)
    .join("\n");

  return `namespace shop

fn manifest() -> str { ${JSON.stringify(json)} }

fn expected() -> boundary.Pins {
    boundary.Pins {
${values}
    }
}
`;
}

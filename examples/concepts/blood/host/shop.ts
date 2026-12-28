import {
  admitWhen,
  b,
  bindProjection,
  compileInteractions,
  declaredInteractionError,
  defineInteraction,
  installInteractions,
  realizeDirect,
} from "@foxworth/boundary";

// TypeScript owns the contract. Blood implements the same operation in host.blood.
const shop = {
  quote: defineInteraction({
    id: "shop.quote",
    input: b.object({ quantity: b.integer({ minimum: 1, maximum: 1000 }) }),
    output: b.object({ totalCents: b.integer({ minimum: 0 }) }),
    errors: { insufficient_stock: b.object({ available: b.integer({ minimum: 0 }) }) },
    reads: ["stock", "prices"],
  }),
};
const program = compileInteractions(shop);
const projection = program.projectAll("direct");
export const quote = projection.handles.quote;

// A reference implementation for comparing the two hosts over Handoff.
const { installation } = installInteractions<typeof shop, boolean>(program, {
  installationId: "shop:v1",
  realizations: {
    quote: realizeDirect(({ quantity }: { quantity: number }) => {
      if (quantity > 99) {
        throw declaredInteractionError(shop.quote, "insufficient_stock", { available: 99 });
      }
      return { totalCents: 250 * quantity };
    }, "quote:v1"),
  },
});
const bound = bindProjection(projection, installation, {
  admit: admitWhen((member: boolean) => member, "members-only"),
});
if (bound.status !== "bound") throw new Error("Could not bind the shop projection");
export const binding = bound.binding;

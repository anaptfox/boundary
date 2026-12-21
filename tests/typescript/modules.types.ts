import { createModuleHost, defineInteraction, defineModule } from "@foxworth/boundary";
import { hashJson, portableSchema } from "@foxworth/boundary/program";

const Input = portableSchema<{ readonly id: string }>({
  type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false,
});
const Output = portableSchema<{ readonly id: string; readonly label: string }>({
  type: "object", properties: { id: { type: "string" }, label: { type: "string" } }, required: ["id", "label"], additionalProperties: false,
});
const library = defineModule({
  read: defineInteraction({ id: "library.read", input: Input, output: Output }),
  save: defineInteraction({ id: "library.save", input: Output, output: Output }),
});
const mounted = library.install<{ principal: string }>({
  handlers: { read: input => ({ ...input, label: "result" }) },
  requests: { save: {
    controlDigest: hashJson("module-types", {}),
    previewSchema: Output,
    request: input => input,
  } },
});
const host = createModuleHost({
  installationId: "types:modules", realizationVersion: "v1", modules: { library: mounted },
  callers: { agent: { select: { library: library.select({ direct: ["read"], request: ["save"] }) }, admit: ({context}) => context.principal === "agent" } },
});
const agent = host.connect("agent", {principal: "agent"});
// @ts-expect-error installed module requires an authenticated principal
host.connect("agent", {});
agent.library.direct.read({ id: "1" }).then(result => {
  if (result.kind === "ok") result.value.label satisfies string;
});
agent.library.request.save({ id: "1", label: "one" }).then(result => {
  if (result.kind === "proposed") result.proposal satisfies import("@foxworth/boundary/program").JsonValue;
});
// @ts-expect-error selection has no direct save method
agent.library.direct.save({ id: "1", label: "one" });
// @ts-expect-error selection has no request read method
agent.library.request.read({ id: "1" });
// @ts-expect-error schema requires id
agent.library.direct.read({});

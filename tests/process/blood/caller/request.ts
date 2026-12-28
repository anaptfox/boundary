import { b, createHost } from "@foxworth/boundary";
import { executeHandoff } from "@foxworth/boundary/handoff";
import { zodSchemaAdapter } from "@foxworth/boundary/program/zod";
import type { Target } from "../../../../examples/concepts/blood/bridge.ts";
import { interactions } from "../../../typescript/cross-language/native.ts";

// Both modes exist on this host. Only the request method goes into the Blood service.
export function requestHost(realizationVersion = "v1") {
  const count = { proposals: 0, applied: 0 };
  const host = createHost({ create: interactions.create }, {
    installationId: "todos:proposals",
    realizationVersion,
    schemas: [zodSchemaAdapter],
    handlers: {
      create(input, _member: boolean) {
        count.applied++;
        return { id: "unexpected", title: input.title, completed: false };
      },
    },
    requests: {
      create: {
        previewSchema: b.string(),
        request(input, _member: boolean) {
          count.proposals++;
          return input.title;
        },
      },
    },
    callers: { agent: { direct: [], request: ["create"], admit: member => member } },
  });
  const binding = host.bindings.agent;
  const target = (member: boolean) => ({
    manifest: binding.manifest,
    invoke: sent => executeHandoff(binding, sent, member),
  } satisfies Target);
  return { count, target, revoke: () => host.bindingControllers.agent.revoke() };
}

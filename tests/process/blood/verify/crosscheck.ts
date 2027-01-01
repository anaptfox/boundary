// Blood v0.0.19 (2d107f137191b2c89b36998034017627a48fbf34):
// pkg/verify/spec_inference_tests.blood:7-43,425-428 and pkg/verify/model_tests.blood:501-518,640-658
// inform exact exploration and replay. Only a complete graph is accepted here.
// Run the schedules emitted by the finite Blood model against fresh TypeScript bindings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  bindProjection, compileInteractions, defineInteraction, implementInteractions,
  installInteractions, InteractionFault, projectInteractions, restrictBinding, type Admission,
} from "@foxworth/boundary";
import { portableSchema } from "@foxworth/boundary/program";
import { createControlRequestContributions } from "../../../../packages/core/host/control.ts";

const text = portableSchema<string>({ type: "string" });
const actions = {
  save: defineInteraction({ id: "model.save", input: text, output: text, changes: ["documents"] }),
};
const program = compileInteractions(actions);

function project(mask: number) {
  const modes = (["direct", "request"] as const).filter((_, bit) => mask & (1 << bit));
  return projectInteractions(program, { save: { interaction: program.handles.save, modes } });
}

// Schedules in main.blood: normal, parent/child denial, revocation before the
// call, then revocation during the parent's or the child's awaited admission.
async function trial(parent: number, child: number, call: number, schedule: number) {
  let applied = 0;
  let proposed = 0;
  const { installation, controller } = installInteractions<typeof actions, undefined>(program, {
    installationId: "model:test",
    implementations: implementInteractions<typeof actions, undefined>(actions, {
      save(input) {
        applied++;
        return input;
      },
    }),
    requests: createControlRequestContributions<typeof actions, undefined>(program, {
      save: {
        interaction: program.handles.save,
        controlDigest: program.handles.save.contractDigest,
        previewSchema: text,
        request(input) {
          proposed++;
          return input;
        },
      },
    }),
    realizationIds: { save: { direct: "model:direct", request: "model:proposal" } },
  });
  const admit = (stage: 1 | 2): Admission<undefined> => async () => {
    if (schedule === stage) return { decision: "deny", reason: "model" };
    if (schedule === stage + 3) {
      await Promise.resolve();
      controller.revoke();
    }
    return { decision: "allow" };
  };

  const root = bindProjection(project(parent), installation, { admit: admit(1) });
  assert.equal(root.status, "bound");
  const next = restrictBinding(root.binding, { projection: project(child), admit: admit(2) });
  if (next.status !== "bound") {
    assert.deepEqual(next.report.issues.map(issue => issue.reason), ["mode-not-selected"]);
    return ["unrealized", applied, proposed];
  }
  if (schedule === 3) root.controller.revoke();
  const { binding } = next;
  const mode = call === 1 ? "direct" : "request";
  const interaction = binding.resolve("model.save");
  assert(interaction);
  try {
    const out = await binding.invoke({ interaction, mode, input: "ok" });
    assert.equal(out.certainty, out.result.kind === "returned" ? "completed" : "not-started");
    return [out.result.kind === "fault" ? out.result.cause : out.result.kind, applied, proposed];
  } catch (error) {
    if (!(error instanceof InteractionFault)) throw error;
    assert.equal(error.cause, "invalid-invocation");
    assert.equal(error.certainty, "not-started");
    return ["unselected", applied, proposed];
  }
}

const report = execFileSync(process.argv[2], [], { encoding: "utf8", timeout: 30_000 });
const seen = new Set<string>();
const outcomes = new Set<string>();
const witnesses = new Set<string>();
let graph: number[] | undefined;
for (const line of report.trimEnd().split("\n")) {
  if (line.startsWith("graph ")) {
    assert.equal(graph, undefined);
    graph = line.split(" ").slice(1).map(Number);
    continue;
  }
  if (line.startsWith("witness ")) {
    const [defect, trace] = line.slice("witness ".length).split(": ");
    assert(trace);
    witnesses.add(defect);
    continue;
  }
  // Validate every dimension before counting cases, so a different set of
  // schedules cannot reach the same total by including out-of-range values.
  const row = /^case ([1-3]) ([1-3]) ([12]) ([0-5]) (\w+) ([01]) ([01])$/.exec(line);
  assert(row, line);
  const [, p, c, m, r, expected, effects, proposals] = row;
  const key = [p, c, m, r].join("/");
  assert(!seen.has(key), key);
  seen.add(key);
  assert.deepEqual(await trial(+p, +c, +m, +r), [expected, +effects, +proposals], key);
  outcomes.add(expected);
}
// Expect all reachable states and edges, depth 8 and no symmetry folding.
assert.deepEqual(graph, [91, 127, 8, 0]);
assert.deepEqual(witnesses, new Set([
  "child widened", "unselected mode", "denied dispatch",
  "revoked dispatch", "request applied", "duplicate dispatch",
]));
console.log("Blood explored", graph[0], "states and", graph[1], "edges and replayed", witnesses.size, "counterexamples");
assert.equal(seen.size, 3 * 3 * 2 * 6);
assert.deepEqual(outcomes, new Set(["returned", "proposed", "denied", "revoked", "unselected", "unrealized"]));
console.log("Blood model matched the native Blood and TypeScript hosts on", seen.size, "schedules");

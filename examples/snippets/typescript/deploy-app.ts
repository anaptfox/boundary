/**
 * The app in the README and the launch film: one set of actions, four callers.
 * A real transport authenticates callers before constructing Who.
 */
import { b, createHost, defineInteraction } from "@foxworth/boundary";

export type Who = { kind: "dashboard" | "cli" | "agent" | "owner" };
const is = (kind: Who["kind"]) => (who: Who) => who.kind === kind;
const isDashboard = is("dashboard"), isCli = is("cli"), isAgent = is("agent"), isOwner = is("owner");

const Version = b.object({ version: b.string() });
const Lines = b.object({ lines: b.array(b.string()) });
const Done = b.object({ done: b.boolean() });

const preview = defineInteraction({ id: "app.preview", output: Version, reads: ["app"], changes: ["previews"] });
// #region action
const promote = defineInteraction({
  id: "app.promote",
  output: Version,
  reads: ["previews"],
  changes: ["production"],
});
// #endregion action

export const actions = {
  read: defineInteraction({ id: "app.read", output: Version, reads: ["production"], changes: [] }),
  logs: defineInteraction({ id: "app.logs", output: Lines, reads: ["logs"], changes: [] }),
  metrics: defineInteraction({ id: "app.metrics", output: Lines, reads: ["metrics"], changes: [] }),
  preview,
  promote,
  rollback: defineInteraction({ id: "app.rollback", output: Version, reads: ["production"], changes: ["production"] }),
  domains: defineInteraction({ id: "app.domains", output: Done, reads: ["domains"], changes: ["domains"] }),
  secrets: defineInteraction({ id: "app.secrets", output: Done, reads: ["secrets"], changes: ["secrets"] }),
  remove: defineInteraction({ id: "app.remove", output: Done, reads: ["app"], changes: ["app"] }),
} as const;

export function createDeployExample() {
  const app = { production: "v1", preview: "v1" };
  const ran: string[] = [];
  const track = <T>(name: string, run: () => T) => (_who: Who) => { ran.push(name); return run(); };
  const handlers = {
    read: track("read", () => ({ version: app.production })),
    logs: track("logs", () => ({ lines: ["ready"] })),
    metrics: track("metrics", () => ({ lines: ["requests 12"] })),
    preview: track("preview", () => ({ version: (app.preview = "v2") })),
    promote: track("promote", () => ({ version: (app.production = app.preview) })),
    rollback: track("rollback", () => ({ version: (app.production = "v1") })),
    domains: track("domains", () => ({ done: true })),
    secrets: track("secrets", () => ({ done: true })),
    remove: track("remove", () => ({ done: true })),
  };

  // #region host
  const host = createHost(actions, {
    installationId: "deploy:local:1",
    realizationVersion: "release-1",
    handlers,
    callers: {
      dashboard: { direct: ["read", "logs", "metrics"], admit: isDashboard },
      cli: { direct: ["read", "preview", "promote", "rollback"], admit: isCli },
      agent: { direct: ["read", "logs", "preview"], admit: isAgent },
      owner: {
        direct: [
          "read", "logs", "metrics", "preview", "promote",
          "rollback", "domains", "secrets", "remove",
        ],
        admit: isOwner,
      },
    },
  });
  // #endregion host

  async function run() {
    const agent: Who = { kind: "agent" }, owner: Who = { kind: "owner" };
    // #region calls
    const previewed = await host.tryCallers.agent.preview(agent);
    const refused = await host.tryCallers.owner.promote(agent);
    const stillLive = app.production;
    const promoted = await host.tryCallers.owner.promote(owner);
    // #endregion calls
    return {
      "agent previews": previewed.kind,
      "agent tries to promote": refused.kind,
      "production after that": stillLive,
      "owner promotes": promoted.kind,
      "production now": app.production,
    };
  }

  return { host, ran, run };
}

if (import.meta.main) console.log(await createDeployExample().run());

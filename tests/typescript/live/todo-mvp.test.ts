import { describe, expect, it } from "vitest";
import { createProjectionClient, handlesFromBinding } from "@foxworth/boundary/client";
import { fetchTransport } from "@foxworth/boundary/http";
import { createProjectionElectronMain } from "@foxworth/boundary/electron";
import { createTodoServing } from "../../../examples/apps/typescript/todo-multisurface/serve";
import { fakeElectron } from "../helpers/electron";

describe("Todo MVP localhost transport", () => {
  it("mounts the same serving on an Electron HTTP door", async () => {
    const serving = await createTodoServing();
    const main = await createProjectionElectronMain({
      electron: fakeElectron().electron,
      handler: serving.handler,
      port: 0,
      scheme: false,
      ipcChannel: false,
      partition: "persist:boundary-todo",
      openWindow: false,
    });
    try {
      const client = createProjectionClient(fetchTransport({ baseUrl: main.baseUrl + "/_boundary/agent" }));
      const handles = await handlesFromBinding(client);
      expect(Object.keys(handles).sort()).toEqual(["complete", "list", "reopen"]);
      await client.call(serving.host.agent.handles.complete, { id: 1 });
      expect(serving.host.store.get(1)?.completed).toBe(true);
    } finally {
      await main.close();
    }
  });
});

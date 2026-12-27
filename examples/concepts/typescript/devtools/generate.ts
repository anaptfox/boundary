import { draftReadbacks } from "@foxworth/boundary/devtools";
import { current as todo } from "../../../apps/typescript/todo-multisurface/devtools";
import { runTodoHost } from "../../../apps/typescript/todo-multisurface/run";
import { current as folio } from "../../../apps/typescript/document-workspace/dev/fixture";
import { edit } from "../../../apps/typescript/document-workspace/dev/behaviors";

export const apps = {
  todo: {
    draft: () => draftReadbacks(todo, runTodoHost),
    file: new URL("../../../apps/typescript/todo-multisurface/readbacks.generated.ts", import.meta.url),
  },
  folio: {
    draft: () => draftReadbacks(folio, edit),
    file: new URL("../../../apps/typescript/document-workspace/dev/readbacks.generated.ts", import.meta.url),
  },
};

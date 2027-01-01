import { testApp } from "@foxworth/boundary/devtools";
import { current as todo } from "../../../apps/typescript/todo-multisurface/fixture";
import { runTodoHost } from "../../../apps/typescript/todo-multisurface/run";
import { current as documents } from "../../../apps/typescript/document-workspace/dev/fixture";
import { edit } from "../../../apps/typescript/document-workspace/dev/behaviors";

export const todos = testApp(todo, runTodoHost);
export const folio = testApp(documents, edit);

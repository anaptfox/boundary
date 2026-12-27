import { join } from "node:path";
import { createNextServerCaller } from "@foxworth/boundary/frameworks/next";
import { recordActivity, tracedContext } from "./activity";
import type { EntryPoint } from "./activity-types";
import type { DemoContext } from "./context";
import { createDocumentHost } from "./document-host";
import { readDocument, saveDocument } from "./documents";

export { documentSchemas, projection, readProjection } from "./document-host";

export const { binding, readBinding, publications } = await createDocumentHost({
  store: { readDocument, saveDocument },
  database: process.env.BOUNDARY_FOLIO_PUBLICATIONS ?? join(process.cwd(), "data/publications.sqlite"),
  sourceRoot: process.env.BOUNDARY_FOLIO_SOURCE_ROOT ?? process.cwd(),
});

export function documentCaller(
  context: () => DemoContext | Promise<DemoContext>,
  afterAction?: () => void | Promise<void>,
  source?: EntryPoint,
) {
  return createNextServerCaller({ binding,
    context: async () => { const current = await context(); return source ? tracedContext(current, source) : current; },
    afterAction: async (completion) => {
      if (!afterAction) return;
      await afterAction();
      await recordActivity(completion.context, { stage: "refresh", interactionId: completion.interactionId, detail: "Next.js revalidatePath('/') completed after the successful interaction." });
    },
  });
}

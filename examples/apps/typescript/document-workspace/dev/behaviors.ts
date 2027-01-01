import type { Behavior } from "@foxworth/boundary/devtools";
import { demoContextFromCookie } from "../lib/context";
import { projection, type DocumentHost } from "../lib/document-host";

export const editor = demoContextFromCookie("boundary_demo_session=alice");
export const reader = demoContextFromCookie("boundary_demo_session=bob");
const document = { id: "doc-1" } as const;

export async function edit({ binding }: DocumentHost) {
  const caller = binding.connect().direct;
  const previous = await caller.get(document, editor);
  const input = { ...document, title: "Revision probe", body: "Changed paragraph", expectedRevision: previous.revision };
  const reply = await caller.save(input, editor);
  return { input, reply };
}

export const visibleSave: Behavior<DocumentHost> = {
  id: "folio/reader-sees-saved-draft/v1",
  expected: { acknowledged: true, nextRevision: true, sameTitle: true, sameBody: true },
  async run(host) {
    const { input, reply } = await edit(host);
    const seen = await host.readBinding.connect().direct.get(document, reader);
    return {
      acknowledged: reply.title === input.title && reply.body === input.body,
      nextRevision: seen.revision === input.expectedRevision + 1 && reply.revision === seen.revision,
      sameTitle: seen.title === input.title,
      sameBody: seen.body === input.body,
    };
  },
};

// Three intentionally stale submissions exercise the detector in a disposable store.
export async function conflicts(host: DocumentHost) {
  const { input } = await edit(host);
  const caller = host.binding.connect().try;
  for (let i = 0; i < 3; i++) await caller.save(input, editor);
}

export const reviewOnly = {
  id: "folio/request-requires-review/v1",
  expected: { pending: true, published: false },
  async run({ binding, readBinding }) {
    const caller = binding.connect();
    const { revision } = await caller.direct.get(document, editor);
    await caller.request(projection.handles.publish, { ...document, expectedRevision: revision }, editor);
    const status = await readBinding.connect().direct.publicationStatus(document, reader);
    return {
      pending: status.proposals.length === 1 && status.proposals[0]?.state === "needs-review" &&
        status.proposals[0].revision === revision,
      published: status.published !== null,
    };
  },
} satisfies Behavior<DocumentHost>;

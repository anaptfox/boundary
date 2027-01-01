import { describe, expect, it } from "vitest";
import { firstOnly } from "../../examples/apps/typescript/todo-multisurface/lying-store";
import { swapped } from "../../examples/apps/typescript/document-workspace/dev/lying-store";
import { editor, reader } from "../../examples/apps/typescript/document-workspace/dev/behaviors";

describe("synthetic input controls", () => {
  it.each([
    { id: 1, detected: false },
    { id: 2, detected: true },
  ])("requesting Todo $id exposes the fixed target = $detected", async ({ id, detected }) => {
    const fixture = await firstOnly(() => {});
    try {
      const { agentCaller, agentContext, screenCaller, screenContext } = fixture.subject;
      const reply = await agentCaller.direct.complete({ id }, agentContext);
      const rows = await screenCaller.direct.list(screenContext);
      expect(reply).toMatchObject({ id: 1, completed: true });
      expect(rows.find(row => row.id === reply.id)).toEqual(reply);
      expect(rows.find(row => row.id === id)?.completed).toBe(!detected);
    } finally {
      await fixture.dispose?.();
    }
  });

  it.each([
    { title: "x", body: "x", detected: false },
    { title: "Heading", body: "Paragraph", detected: true },
  ])("saving '$title' and '$body' exposes swapped fields = $detected", async ({ title, body, detected }) => {
    const fixture = await swapped(() => {});
    try {
      const { binding, readBinding } = fixture.subject;
      const id = "doc-1";
      const reply = await binding.connect().direct.save({ id, title, body, expectedRevision: 1 }, editor);
      const seen = await readBinding.connect().direct.get({ id }, reader);
      expect(reply).toMatchObject({ id, title: body, body: title, revision: 2 });
      expect(seen).toEqual(reply);
      expect(seen.title !== title && seen.body !== body).toBe(detected);
    } finally {
      await fixture.dispose?.();
    }
  });
});

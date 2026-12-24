
export type DemoContext = Readonly<{
  session: "alice" | "bob";
  documentId: "doc-1";
  canEdit: boolean;
  /** Server-mapped delegation, never accepted from tool arguments. */
  delegation?: Readonly<{ executor: string; delegator: "alice" | "bob"; workspace: string; mayDraft: boolean }>;
}>;

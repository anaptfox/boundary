/** Authenticated owner identity carried into application and Control hooks. */
export type HarnessOwnerIdentity = Readonly<{ principal: string }>;

export type HarnessOwnerAccess =
  | Readonly<{
      mode: "authenticated";
      authenticate: (request: Request) => HarnessOwnerIdentity | null | Promise<HarnessOwnerIdentity | null>;
    }>
  | Readonly<{
      /** Use only when the embedding process itself is a trusted local boundary. */
      mode: "trusted-local";
      principal: string;
    }>;

/** Resolve an explicitly configured owner identity; absence is never owner access. */
export async function resolveHarnessOwner(
  request: Request,
  access: HarnessOwnerAccess,
): Promise<HarnessOwnerIdentity | null> {
  let identity: HarnessOwnerIdentity | null;
  try {
    if (access?.mode === "trusted-local") {
      identity = { principal: access.principal };
    } else if (access?.mode === "authenticated") {
      identity = await access.authenticate(request);
    } else {
      return null;
    }
  } catch {
    return null;
  }
  if (!identity || typeof identity.principal !== "string" || !identity.principal.trim()) {
    return null;
  }
  return Object.freeze({ principal: identity.principal.trim() });
}

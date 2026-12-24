import type { HarnessOwnerAccess } from "../../src/core/owner";

export function trustedLocalOwner(principal = "test-owner"): HarnessOwnerAccess {
  return Object.freeze({ mode: "trusted-local", principal });
}

export function authenticatedOwner(
  authenticate: Extract<HarnessOwnerAccess, { mode: "authenticated" }>["authenticate"],
): HarnessOwnerAccess {
  return Object.freeze({ mode: "authenticated", authenticate });
}

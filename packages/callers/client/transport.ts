import type { ProjectionBindingManifest } from "@foxworth/boundary";
import type { HandoffInvocation, HandoffOutcome } from "@foxworth/boundary/handoff";

export type ClientInspectOptions = Readonly<{
  ifNoneMatch?: string;
  signal?: AbortSignal;
}>;

export type ClientInspectEnvelope =
  | Readonly<{
      manifest: ProjectionBindingManifest;
      etag?: string;
      notModified?: false;
    }>
  | Readonly<{
      notModified: true;
      etag?: string;
    }>;

/**
 * Return type of `ClientTransport.inspect(options?)`.
 *
 * Non-HTTP couriers only need to return a bare `ProjectionBindingManifest`.
 * Transports supporting conditional revalidation may return `ClientInspectEnvelope`.
 */
export type ClientInspectResult =
  | ProjectionBindingManifest
  | ClientInspectEnvelope;

export type ClientInvokeFraming = Readonly<{
  headers?: HeadersInit;
  signal?: AbortSignal;
}>;

export interface ClientTransport {
  inspect(options?: ClientInspectOptions): Promise<ClientInspectResult>;
  invoke(
    invocation: HandoffInvocation,
    framing?: ClientInvokeFraming,
  ): Promise<HandoffOutcome>;
  close?(): void;
}

export type NormalizedInspectResult =
  | Readonly<{ notModified: true; etag?: string }>
  | Readonly<{
      notModified: false;
      manifest: unknown;
      etag?: string;
    }>;

export function normalizeInspectResult(
  result: ClientInspectResult | unknown,
): NormalizedInspectResult {
  if (result !== null && typeof result === "object" && !Array.isArray(result)) {
    const candidate = result as Record<string, unknown>;
    if (candidate.notModified === true) {
      return Object.freeze({
        notModified: true as const,
        ...(typeof candidate.etag === "string" ? { etag: candidate.etag } : {}),
      });
    }
    if ("manifest" in candidate && !("bindingDigest" in candidate)) {
      return Object.freeze({
        notModified: false as const,
        manifest: candidate.manifest,
        ...(typeof candidate.etag === "string" ? { etag: candidate.etag } : {}),
      });
    }
  }
  return Object.freeze({
    notModified: false as const,
    manifest: result,
  });
}

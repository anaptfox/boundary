import {
  hashJson,
  type JsonValue,
  type Sha256Digest,
} from "@foxworth/boundary/program";
import {
  createRequestId,
  errorEnvelope,
  okEnvelope,
  type HarnessEnvelope,
} from "./envelopes";

export type TwoPhasePreviewResult<Preview extends JsonValue> = Readonly<{
  previewToken: Sha256Digest;
  expiresAt: string;
  preview: Preview;
}>;

export type TwoPhaseApplyInput = Readonly<{
  previewToken: string;
  confirm: true;
  requestId?: string;
}>;

export type TwoPhaseAcceptanceOptions<Context, Input, Preview extends JsonValue, Applied> = Readonly<{
  /** Must return true strictly for local owner callers; false for agents/MCP/grants. */
  isOwner(context: Context): boolean | Promise<boolean>;
  preview(input: Input, context: Context): Preview | Promise<Preview>;
  apply(input: Input, preview: Preview, context: Context): Applied | Promise<Applied>;
  ttlMs?: number;
  clock?: () => number;
}>;

export type TwoPhaseAcceptance<Context, Input, Preview extends JsonValue, Applied> = Readonly<{
  preview(
    input: Input,
    context: Context,
    options?: Readonly<{ requestId?: string }>,
  ): Promise<HarnessEnvelope<TwoPhasePreviewResult<Preview>>>;
  apply(
    request: TwoPhaseApplyInput,
    context: Context,
  ): Promise<HarnessEnvelope<Applied>>;
}>;

/**
 * Process-local confirmation for structured-cloneable inputs. The host must
 * authenticate both calls and exclude agents and grants in isOwner. Any
 * authorized owner with the token may confirm. Use Control for durable proposals.
 */
export function createTwoPhaseAcceptance<
  Context,
  Input,
  Preview extends JsonValue,
  Applied,
>(
  options: TwoPhaseAcceptanceOptions<Context, Input, Preview, Applied>,
): TwoPhaseAcceptance<Context, Input, Preview, Applied> {
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError("Invalid acceptance TTL");
  const clock = options.clock ?? (() => Date.now());
  function nowMs() {
    const value = clock();
    if (!Number.isSafeInteger(value)) throw new RangeError("Invalid acceptance clock");
    return value;
  }
  const pending = new Map<
    string,
    { input: Input; preview: Preview; expiresAtMs: number }
  >();

  return Object.freeze({
    async preview(input, context, previewOptions = {}) {
      const requestId = previewOptions.requestId ?? createRequestId();
      if ((await options.isOwner(context)) !== true) {
        return errorEnvelope(
          {
            code: "OWNER_REQUIRED",
            disposition: "policy_deny",
            message: "Previewing acceptance requires owner authority.",
            retry: "never",
          },
          { requestId, delivery: "not_started" },
        );
      }
      const snapshot = structuredClone(input);
      const preview = structuredClone(await options.preview(structuredClone(snapshot), context));
      const now = nowMs();
      for (const [key, record] of pending) {
        if (now >= record.expiresAtMs) pending.delete(key);
      }
      const expiresAtMs = now + ttlMs;
      const previewToken = hashJson("boundary.harness.two-phase-preview/v1", {
        nonce: createRequestId("prev"),
        preview,
        expiresAtMs,
      });
      const expiresAt = new Date(expiresAtMs).toISOString();
      pending.set(previewToken, { input: snapshot, preview: structuredClone(preview), expiresAtMs });
      return okEnvelope(
        Object.freeze({
          previewToken,
          expiresAt,
          preview,
        }),
        { requestId, delivery: "awaiting_confirmation" },
      );
    },

    async apply(request, context) {
      const requestId = request.requestId ?? createRequestId();
      if ((await options.isOwner(context)) !== true) {
        return errorEnvelope(
          {
            code: "OWNER_REQUIRED",
            disposition: "policy_deny",
            message: "Applying acceptance is owner-only and cannot be invoked by agents or grants.",
            retry: "never",
          },
          { requestId, delivery: "not_started" },
        );
      }
      if (request.confirm !== true) {
        return errorEnvelope(
          {
            code: "CONFIRMATION_REQUIRED",
            disposition: "validation",
            message: "Explicit `confirm: true` is required to apply acceptance.",
            retry: "after-correction",
          },
          { requestId, delivery: "not_started" },
        );
      }
      const token = request.previewToken;
      const record = pending.get(token);
      if (!record) {
        return errorEnvelope(
          {
            code: "PREVIEW_NOT_FOUND",
            disposition: "stale",
            message: "Acceptance preview token is unknown or already consumed.",
            retry: "refresh",
            recovery: "Run preview again to inspect current state before applying.",
          },
          { requestId, delivery: "not_started" },
        );
      }
      if (nowMs() >= record.expiresAtMs) {
        pending.delete(token);
        return errorEnvelope(
          {
            code: "PREVIEW_EXPIRED",
            disposition: "stale",
            message: "Acceptance preview token has expired.",
            retry: "refresh",
            recovery: "Run preview again to obtain a fresh preview token.",
          },
          { requestId, delivery: "not_started" },
        );
      }
      pending.delete(token);
      try {
        const applied = await options.apply(record.input, record.preview, context);
        return okEnvelope(applied, { requestId, delivery: "committed" });
      } catch {
        return errorEnvelope(
          {
            code: "ACCEPTANCE_APPLY_FAILED",
            disposition: "fault",
            message: "Acceptance failed after dispatch. Verify the outcome before proceeding.",
            retry: "never",
          },
          { requestId, delivery: "unknown" },
        );
      }
    },
  });
}

import { createHash } from "node:crypto";
import {
  sanitizeAtifTrajectory,
  type AtifSanitizationOptions,
  type AtifSanitizationResult
} from "./sanitizer.js";
import type { ExactEmbeddingTokenAccounting } from "../exact-embedding-tokenizer.js";

export interface AtifTokenAccountingReport {
  schemaVersion: "koed-atif-token-accounting-report-v1";
  postprocessingElapsedMs: number;
  uniqueTexts: number;
  tokenizerCalls: number;
  identity?: Readonly<ExactEmbeddingTokenAccounting>;
}

export interface AsyncAtifSanitizationOptions extends Omit<
  AtifSanitizationOptions,
  "countEmbeddingTokens"
> {
  countEmbeddingTokens(
    text: string,
    signal?: AbortSignal
  ): number | Promise<number>;
  tokenAccounting?: Readonly<ExactEmbeddingTokenAccounting>;
  signal?: AbortSignal;
  onAccounting?(
    report: Readonly<AtifTokenAccountingReport>
  ): void | Promise<void>;
}

const keyFor = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** No provisional manifest or count escapes: the canonical checker runs again with exact counts. */
export const sanitizeAtifTrajectoryAsync = async (
  input: string | Buffer,
  options: AsyncAtifSanitizationOptions
): Promise<AtifSanitizationResult> => {
  const started = performance.now();
  const {
    countEmbeddingTokens,
    tokenAccounting,
    signal,
    onAccounting,
    ...policy
  } = options;
  signal?.throwIfAborted();
  const bytes = Buffer.isBuffer(input) ? Buffer.from(input) : input;
  const pinnedPolicy = structuredClone(policy);
  const pinnedIdentity = tokenAccounting
    ? Object.freeze(structuredClone(tokenAccounting))
    : undefined;
  const texts = new Map<string, string>();
  // The first pass performs every structural, privacy and cutoff check before tokenization.
  // Zero is an enumeration sentinel only; this result must never be persisted or returned.
  sanitizeAtifTrajectory(bytes, {
    ...pinnedPolicy,
    countEmbeddingTokens(text) {
      texts.set(keyFor(text), text);
      return 0;
    }
  });
  const counts = new Map<string, number>();
  for (const [key, text] of texts) {
    signal?.throwIfAborted();
    const count = await countEmbeddingTokens(text, signal);
    if (!Number.isSafeInteger(count) || count < 0)
      throw new Error("INVALID_EXACT_TOKENIZER_COUNT");
    counts.set(key, count);
  }
  signal?.throwIfAborted();
  const result = sanitizeAtifTrajectory(bytes, {
    ...pinnedPolicy,
    countEmbeddingTokens(text) {
      const count = counts.get(keyFor(text));
      if (count === undefined) throw new Error("EXACT_TOKENIZER_LOOKUP_MISS");
      return count;
    }
  });
  if (pinnedIdentity) result.manifest.tokenAccounting = { ...pinnedIdentity };
  await onAccounting?.(
    Object.freeze({
      schemaVersion: "koed-atif-token-accounting-report-v1",
      postprocessingElapsedMs: performance.now() - started,
      uniqueTexts: texts.size,
      tokenizerCalls: counts.size,
      ...(pinnedIdentity ? { identity: pinnedIdentity } : {})
    })
  );
  return result;
};

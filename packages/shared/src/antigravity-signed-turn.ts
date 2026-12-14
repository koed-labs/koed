import { createHash } from "node:crypto";
import { z } from "zod";

export const antigravityTranscriptMaximumBytes = 512 * 1024 * 1024;
export const antigravityObservedTurnMaximumBytes = 16 * 1024 * 1024;
const maximumTurnSegments = 128;

export const antigravityObservedTurnSchema = z
  .strictObject({
    startOffset: z
      .number()
      .int()
      .nonnegative()
      .max(antigravityTranscriptMaximumBytes),
    endOffset: z
      .number()
      .int()
      .positive()
      .max(antigravityTranscriptMaximumBytes),
    digest: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .refine(
    ({ startOffset, endOffset }) =>
      endOffset > startOffset &&
      endOffset - startOffset <= antigravityObservedTurnMaximumBytes
  );
export type AntigravityObservedTurn = z.infer<
  typeof antigravityObservedTurnSchema
>;

/** Read only the attested interval from contiguous, already verified segments. */
export const readAttestedAntigravityTurn = async (
  proof: AntigravityObservedTurn,
  readSegment: (offset: number) => Promise<{
    startOffset: number;
    endOffset: number;
    bytes: Uint8Array;
  } | null>
): Promise<Buffer | null> => {
  if (!antigravityObservedTurnSchema.safeParse(proof).success) return null;
  const parts: Uint8Array[] = [];
  let offset = proof.startOffset;
  while (offset < proof.endOffset) {
    if (parts.length >= maximumTurnSegments) return null;
    const segment = await readSegment(offset);
    if (
      !segment ||
      segment.startOffset > offset ||
      (parts.length > 0 && segment.startOffset !== offset) ||
      segment.endOffset <= offset ||
      segment.bytes.length !== segment.endOffset - segment.startOffset
    )
      return null;
    const start = offset - segment.startOffset;
    if (start > 0 && segment.bytes[start - 1] !== 10) return null;
    const end = Math.min(segment.endOffset, proof.endOffset);
    parts.push(segment.bytes.subarray(start, end - segment.startOffset));
    offset = end;
  }
  const bytes = Buffer.concat(parts);
  return bytes.at(-1) === 10 &&
    createHash("sha256").update(bytes).digest("hex") === proof.digest
    ? bytes
    : null;
};

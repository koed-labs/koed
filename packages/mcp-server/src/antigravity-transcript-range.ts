import type { FileHandle } from "node:fs/promises";
import { z } from "zod";

export const antigravityTranscriptBatchBytes = 4 * 1024 * 1024;
export const antigravityTranscriptMaximumBytes = 512 * 1024 * 1024;

const recordEnvelope = z.object({
  created_at: z.string().datetime({ offset: true }),
  status: z.string()
});
const terminalStatuses = new Set(["DONE", "ERROR", "CANCELED", "CANCELLED"]);

export interface AntigravityTranscriptPosition {
  offset: number;
  line: number;
}

export interface AntigravityTranscriptRange {
  start: AntigravityTranscriptPosition;
  end: AntigravityTranscriptPosition;
  bytes: Buffer;
}

export const readAntigravityTranscriptRange = async ({
  file,
  size,
  position,
  captureNotBeforeMs
}: {
  file: FileHandle;
  size: number;
  position: AntigravityTranscriptPosition;
  captureNotBeforeMs: number;
}): Promise<AntigravityTranscriptRange> => {
  if (
    !Number.isSafeInteger(size) ||
    size > antigravityTranscriptMaximumBytes ||
    !Number.isSafeInteger(position.offset) ||
    position.offset < 0 ||
    position.offset > size ||
    !Number.isSafeInteger(position.line) ||
    position.line < 0 ||
    !Number.isFinite(captureNotBeforeMs)
  ) {
    throw new Error("antigravity_transcript_range_invalid");
  }
  const length = Math.min(
    size - position.offset,
    antigravityTranscriptBatchBytes
  );
  const buffer = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await file.read(
      buffer,
      total,
      length - total,
      position.offset + total
    );
    if (!bytesRead) throw new Error("antigravity_transcript_short_read");
    total += bytesRead;
  }
  if (length === antigravityTranscriptBatchBytes && buffer.indexOf(10) < 0)
    throw new Error("antigravity_transcript_record_too_large");

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let startOffset = 0;
  let endOffset = 0;
  let startLine = position.line;
  let endLine = position.line;
  while (endOffset < buffer.length) {
    const newline = buffer.indexOf(10, endOffset);
    if (newline < 0) break;
    const record = recordEnvelope.safeParse(
      JSON.parse(decoder.decode(buffer.subarray(endOffset, newline)))
    );
    const eligible =
      record.success && Date.parse(record.data.created_at) > captureNotBeforeMs;
    if (eligible && !terminalStatuses.has(record.data.status)) break;
    // One journal segment cannot bridge an unretained interval. Start a new
    // generation on the far side of any gap in native offsets.
    if (!eligible && endOffset > startOffset) break;
    endOffset = newline + 1;
    endLine++;
    if (!eligible) {
      startOffset = endOffset;
      startLine = endLine;
    }
  }
  return {
    start: { offset: position.offset + startOffset, line: startLine },
    end: { offset: position.offset + endOffset, line: endLine },
    bytes: buffer.subarray(startOffset, endOffset)
  };
};

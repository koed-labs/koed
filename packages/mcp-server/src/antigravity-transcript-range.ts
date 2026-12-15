import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import {
  antigravityObservedTurnMaximumBytes as observedTurnMaximumBytes,
  antigravityObservedTurnSchema,
  antigravityTranscriptMaximumBytes,
  type AntigravityObservedTurn
} from "@koed-labs/shared";
import { z } from "zod";
import { parseAntigravityTranscriptMessage } from "./antigravity-transcript.js";

export const antigravityTranscriptBatchBytes = 4 * 1024 * 1024;
export class AntigravityRecordError extends Error {}
export class AntigravityOversizedRecordError extends AntigravityRecordError {
  constructor() {
    super("antigravity_transcript_record_too_large");
  }
}

// Validate the whole signed range before persisting any individual batch.
export const requireCapturableAntigravityTurn = (bytes: Buffer): void => {
  for (let offset = 0; offset < bytes.length;) {
    const newline = bytes.indexOf(10, offset);
    const end = newline < 0 ? bytes.length : newline + 1;
    if (end - offset > antigravityTranscriptBatchBytes)
      throw new AntigravityOversizedRecordError();
    offset = end;
  }
};
export {
  antigravityObservedTurnSchema,
  antigravityTranscriptMaximumBytes,
  type AntigravityObservedTurn
};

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

const readBytes = async (file: FileHandle, start: number, length: number) => {
  const buffer = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await file.read(
      buffer,
      total,
      length - total,
      start + total
    );
    if (!bytesRead) throw new Error("antigravity_transcript_short_read");
    total += bytesRead;
  }
  return buffer;
};

const turnDigest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

/** A Stop observation vouches for its last explicit turn, not older turns. */
export const observeAntigravityTurnWithRequest = async (
  file: FileHandle,
  size: number
): Promise<{
  turn: AntigravityObservedTurn;
  requestDigest: string;
} | null> => {
  if (size < 1 || size > antigravityTranscriptMaximumBytes) return null;
  const maximum = Math.min(size, observedTurnMaximumBytes + 1);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let length = Math.min(maximum, 256 * 1024); ;) {
    const start = size - length;
    const tail = await readBytes(file, start, length);
    if (tail.at(-1) !== 10) return null;
    let end = length - 1;
    while (end > 0) {
      const previousNewline = tail.lastIndexOf(10, end - 1);
      if (previousNewline < 0 && start !== 0) break;
      const offset = previousNewline + 1;
      const record: unknown = JSON.parse(
        decoder.decode(tail.subarray(offset, end))
      );
      if (
        typeof record === "object" &&
        record !== null &&
        "source" in record &&
        record.source === "USER_EXPLICIT" &&
        "type" in record &&
        record.type === "USER_INPUT"
      ) {
        if (
          tail.length - offset > observedTurnMaximumBytes ||
          parseAntigravityTranscriptMessage(record)?.actor !== "user"
        )
          return null;
        return {
          turn: {
            startOffset: start + offset,
            endOffset: size,
            digest: turnDigest(tail.subarray(offset))
          },
          requestDigest: turnDigest(tail.subarray(offset, end))
        };
      }
      end = previousNewline;
    }
    if (length === maximum) return null;
    length = Math.min(maximum, length * 2);
  }
};

export const observeAntigravityTurn = async (
  file: FileHandle,
  size: number
): Promise<AntigravityObservedTurn | null> =>
  (await observeAntigravityTurnWithRequest(file, size))?.turn ?? null;

export const readVerifiedAntigravityTurn = async (
  file: FileHandle,
  size: number,
  turn: AntigravityObservedTurn
): Promise<Buffer | null> => {
  if (
    !antigravityObservedTurnSchema.safeParse(turn).success ||
    size < turn.endOffset
  )
    return null;
  const bytes = await readBytes(
    file,
    turn.startOffset,
    turn.endOffset - turn.startOffset
  );
  return turnDigest(bytes) === turn.digest ? bytes : null;
};

export const isAntigravityTurnAfterBoundary = (
  bytes: Buffer,
  captureNotBeforeMs: number,
  firstRequest = false
): boolean => {
  const newline = bytes.indexOf(10);
  if (newline < 0) return false;
  const record: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, newline))
  );
  const envelope = recordEnvelope.safeParse(record);
  const message = parseAntigravityTranscriptMessage(record);
  return (
    envelope.success &&
    Date.parse(envelope.data.created_at) > captureNotBeforeMs &&
    message?.actor === "user" &&
    (!firstRequest || message.stepIndex === 0)
  );
};

export const advanceAntigravityLinePosition = async (
  file: FileHandle,
  position: AntigravityTranscriptPosition,
  end: number
): Promise<AntigravityTranscriptPosition> => {
  let line = position.line;
  let lastByte: number | undefined;
  for (let offset = position.offset; offset < end;) {
    const chunk = await readBytes(
      file,
      offset,
      Math.min(antigravityTranscriptBatchBytes, end - offset)
    );
    for (
      let newline = chunk.indexOf(10);
      newline >= 0;
      newline = chunk.indexOf(10, newline + 1)
    )
      line++;
    lastByte = chunk.at(-1);
    offset += chunk.length;
  }
  if (end > position.offset && lastByte !== 10)
    throw new Error("antigravity_turn_start_not_line_aligned");
  return { offset: end, line };
};

/** Read one bounded chunk of the complete, pre-live prefix. Never bridge a gap. */
export const readAntigravityHistoricalPrefix = async ({
  file,
  size,
  position,
  liveAfterMs,
  maxBytes,
  maxLines = 500
}: {
  file: FileHandle;
  size: number;
  position: AntigravityTranscriptPosition;
  liveAfterMs: number;
  maxBytes: number;
  maxLines?: number;
}): Promise<
  AntigravityTranscriptRange & { complete: boolean; latestActivityAt?: string }
> => {
  if (
    !Number.isSafeInteger(size) ||
    size > antigravityTranscriptMaximumBytes ||
    !Number.isSafeInteger(position.offset) ||
    position.offset < 0 ||
    position.offset > size ||
    !Number.isSafeInteger(position.line) ||
    position.line < 0 ||
    !Number.isFinite(liveAfterMs)
  )
    throw new Error("antigravity_historical_range_invalid");

  const available = size - position.offset;
  const preferred = Math.min(available, maxBytes);
  let buffer = await readBytes(file, position.offset, preferred);
  // A complete native record may be larger than the ordinary batch target.
  if (preferred < available && buffer.indexOf(10) < 0) {
    buffer = await readBytes(
      file,
      position.offset,
      Math.min(available, antigravityTranscriptBatchBytes)
    );
    if (buffer.length < available && buffer.indexOf(10) < 0)
      throw new AntigravityOversizedRecordError();
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let end = 0;
  let line = position.line;
  let complete = false;
  let latestActivity = -Infinity;
  while (end < buffer.length) {
    const newline = buffer.indexOf(10, end);
    if (newline < 0) {
      complete = buffer.length === available;
      break;
    }
    let value: unknown;
    try {
      value = JSON.parse(decoder.decode(buffer.subarray(end, newline)));
    } catch {
      // Only a complete line is permanent. Never include transcript text in diagnostics.
      throw new AntigravityRecordError("antigravity_transcript_record_invalid");
    }
    const record = recordEnvelope.safeParse(value);
    if (
      !record.success ||
      !terminalStatuses.has(record.data.status) ||
      Date.parse(record.data.created_at) > liveAfterMs
    ) {
      complete = true;
      break;
    }
    latestActivity = Math.max(
      latestActivity,
      Date.parse(record.data.created_at)
    );
    end = newline + 1;
    line++;
    if (end >= maxBytes || line - position.line === maxLines) break;
  }
  return {
    start: position,
    end: { offset: position.offset + end, line },
    bytes: buffer.subarray(0, end),
    complete: complete || end === available,
    ...(Number.isFinite(latestActivity)
      ? { latestActivityAt: new Date(latestActivity).toISOString() }
      : {})
  };
};

export const readAntigravityTranscriptRange = async ({
  file,
  size,
  position,
  captureNotBeforeMs,
  observedTurn
}: {
  file: FileHandle;
  size: number;
  position: AntigravityTranscriptPosition;
  captureNotBeforeMs: number;
  observedTurn?: { startOffset: number; bytes: Buffer };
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
  const relativeOffset = observedTurn
    ? position.offset - observedTurn.startOffset
    : 0;
  if (
    observedTurn &&
    (relativeOffset < 0 || relativeOffset + length > observedTurn.bytes.length)
  )
    throw new Error("antigravity_turn_range_mismatch");
  const buffer = observedTurn
    ? observedTurn.bytes.subarray(relativeOffset, relativeOffset + length)
    : await readBytes(file, position.offset, length);
  if (length === antigravityTranscriptBatchBytes && buffer.indexOf(10) < 0)
    throw new AntigravityOversizedRecordError();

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

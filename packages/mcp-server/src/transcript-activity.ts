import { createReadStream } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { CONVERSATION_SOURCE_REPLICATION_MAX_SEGMENT_BYTES } from "@koed-labs/shared";

export async function* readCompleteTranscriptRecords(
  transcriptPath: string,
  completeBoundary: number
): AsyncGenerator<Buffer> {
  if (completeBoundary === 0) return;
  const input = createReadStream(transcriptPath, { end: completeBoundary - 1 });
  let previousChunks: Buffer[] = [];
  for await (const data of input) {
    const chunk = data as Buffer;
    let start = 0;
    for (
      let newline = chunk.indexOf(0x0a);
      newline !== -1;
      newline = chunk.indexOf(0x0a, start)
    ) {
      const suffix = chunk.subarray(start, newline + 1);
      yield previousChunks.length > 0
        ? Buffer.concat([...previousChunks, suffix])
        : suffix;
      previousChunks = [];
      start = newline + 1;
    }
    if (start < chunk.length) previousChunks.push(chunk.subarray(start));
  }
}

export async function readTranscriptPrefixAt(
  transcriptPath: string,
  completeBoundary: number,
  anchorAt: string,
  timestampForRecord: (record: unknown) => string | undefined
) {
  const anchor = Date.parse(anchorAt);
  let frontierOffset = 0;
  let frontierLine = 0;
  let latestActivityAt: string | undefined;
  for await (const bytes of readCompleteTranscriptRecords(
    transcriptPath,
    completeBoundary
  )) {
    let timestamp: string | undefined;
    try {
      timestamp = timestampForRecord(JSON.parse(bytes.toString("utf8")));
    } catch {
      // A malformed record cannot establish when the live suffix began.
    }
    if (timestamp && Date.parse(timestamp) > anchor) break;
    if (timestamp && (!latestActivityAt || timestamp > latestActivityAt))
      latestActivityAt = timestamp;
    frontierOffset += bytes.length;
    frontierLine++;
  }
  return { frontierOffset, frontierLine, latestActivityAt };
}

export const readLastTranscriptTimestamp = async (
  transcriptPath: string,
  completeBoundary: number,
  timestampForRecord: (record: unknown) => string | undefined
): Promise<string | undefined> => {
  if (completeBoundary === 0) return undefined;
  const transcript = await open(transcriptPath, "r");
  try {
    return await readLastTranscriptTimestampFromHandle(
      transcript,
      completeBoundary,
      timestampForRecord
    );
  } finally {
    await transcript.close();
  }
};

export const readLastTranscriptTimestampFromHandle = async (
  transcript: FileHandle,
  boundary: number,
  timestampForRecord: (record: unknown) => string | undefined,
  options: { allowPartialTail?: boolean; maximumScanBytes?: number } = {}
): Promise<string | undefined> => {
  const earliest = Math.max(
    0,
    boundary - (options.maximumScanBytes ?? boundary)
  );
  const read = async (start: number, end: number): Promise<Buffer> => {
    const bytes = Buffer.allocUnsafe(end - start);
    const { bytesRead } = await transcript.read(bytes, 0, bytes.length, start);
    if (bytesRead !== bytes.length) {
      throw new Error("transcript_activity_short_read");
    }
    return bytes;
  };

  // Scan backwards until a record supplies a timestamp. A record can span
  // multiple read windows, so keep its end offset until we find its start.
  let recordEnd = options.allowPartialTail ? undefined : boundary;
  for (let end = boundary; end > earliest;) {
    const start = Math.max(earliest, end - 64 * 1024);
    const bytes = await read(start, end);
    for (let cursor = bytes.length; cursor > 0;) {
      const newline = bytes.lastIndexOf(0x0a, cursor - 1);
      if (newline < 0 && start > 0) break;
      const recordStart = start + newline + 1;
      const recordLength =
        recordEnd === undefined ? 0 : recordEnd - recordStart;
      if (
        recordEnd !== undefined &&
        recordLength > 0 &&
        recordLength <= CONVERSATION_SOURCE_REPLICATION_MAX_SEGMENT_BYTES
      ) {
        const record =
          recordEnd <= end
            ? bytes.subarray(newline + 1, recordEnd - start)
            : await read(recordStart, recordEnd);
        try {
          const timestamp = timestampForRecord(
            JSON.parse(record.toString("utf8"))
          );
          if (timestamp) return timestamp;
        } catch {
          // A malformed record cannot provide a source timestamp.
        }
      }
      recordEnd = recordStart - 1;
      cursor = newline;
    }
    end = start;
  }
  return undefined;
};

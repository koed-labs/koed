import { open, type FileHandle } from "node:fs/promises";
import { CONVERSATION_SOURCE_REPLICATION_MAX_SEGMENT_BYTES } from "@koed-labs/shared";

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

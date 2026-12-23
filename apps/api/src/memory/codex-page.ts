import { buildCodexHistoricalBatchCooperatively } from "@koed-labs/mcp-server/codex-historical-batch";
import { historicalImportBatchSchema } from "./historical-import-schemas.js";

export type CodexPage = Omit<
  Parameters<typeof buildCodexHistoricalBatchCooperatively>[0],
  "now" | "startedAt" | "source"
> & {
  source: Pick<
    Parameters<typeof buildCodexHistoricalBatchCooperatively>[0]["source"],
    "sessionId" | "sourceSessionId" | "sourceFingerprint"
  >;
  segmentIndex: number;
  lastVerifiedDigest: string;
};

export const parseCodexPage = async (input: CodexPage) => {
  const page = await buildCodexHistoricalBatchCooperatively(input);
  if (!page.bytesConsumed) return;
  const times = page.items
    .map((item) => item.eventTime)
    .filter((t): t is string => typeof t === "string")
    .sort();
  const parsed = historicalImportBatchSchema.safeParse({
    segmentIndex: input.segmentIndex,
    lastVerifiedDigest: input.lastVerifiedDigest,
    expectedSourceOffset: input.absoluteStartOffset,
    sourceOffset: input.absoluteStartOffset + page.bytesConsumed,
    sourceLine: page.sourceLine,
    parserState: page.parserState,
    malformedRecordCount: page.malformedRecordCount,
    ...(times.length
      ? { sourceEventFrom: times[0], sourceEventTo: times.at(-1) }
      : {}),
    items: page.items
  });
  return parsed.data;
};

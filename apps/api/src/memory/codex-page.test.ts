import { setImmediate } from "node:timers";
import { describe, expect, it } from "vitest";
import { buildCodexHistoricalBatch } from "@koed-labs/mcp-server/codex-historical-batch";
import { parseCodexPage, type CodexPage } from "./codex-page.js";

const inputFor = (records: unknown[]): CodexPage => ({
  bytes: Buffer.from(
    records.map((record) => JSON.stringify(record) + "\n").join("")
  ),
  absoluteStartOffset: 0,
  lineIndexOffset: 0,
  prior: {},
  source: {
    sessionId: "00000000-0000-4000-8000-000000000001",
    sourceSessionId: "source-session",
    sourceFingerprint: "a".repeat(64)
  },
  selection: {},
  segmentIndex: 0,
  lastVerifiedDigest: "b".repeat(64),
  config: {
    maxBatchRows: 1000,
    maxBatchBytes: 1_000_000,
    maxBatchRuntimeMs: 60_000,
    maxJournalBytesPerBatch: 1_000_000
  }
});

describe("cooperative Codex pages", () => {
  it.each([false, true])(
    "preserves resolved records and checkpoints (paginated: %s)",
    async (paginated) => {
      const records = [
        {
          type: "session_meta",
          payload: { history_mode: paginated ? "paginated" : "legacy" }
        },
        {
          type: "event_msg",
          payload: { type: "agent_message", message: "draft" }
        },
        {
          type: "response_item",
          timestamp: "2026-08-17T00:00:01.000Z",
          payload: {
            type: "message",
            role: "assistant",
            id: "response",
            content: [{ type: "output_text", text: "final answer" }]
          }
        },
        {
          type: "event_msg",
          timestamp: "2026-08-17T00:00:02.000Z",
          payload: { type: "user_message", message: "next" }
        }
      ].map((record, ordinal) => (paginated ? { ...record, ordinal } : record));
      const input = inputFor(records);
      const expected = buildCodexHistoricalBatch(input);
      const page = await parseCodexPage(input);
      expect(page).toMatchObject({
        sourceOffset: expected.bytesConsumed,
        sourceLine: expected.sourceLine,
        parserState: expected.parserState,
        malformedRecordCount: expected.malformedRecordCount,
        items: JSON.parse(JSON.stringify(expected.items))
      });
    }
  );

  it("allows other event-loop work during unresolved lookahead past the row cap", async () => {
    const input = inputFor([
      ...Array.from({ length: 500 }, () => ({
        type: "event_msg",
        payload: { type: "user_message", message: "undated" }
      })),
      {
        type: "event_msg",
        timestamp: "2026-08-17T00:00:01.000Z",
        payload: { type: "user_message", message: "dated" }
      }
    ]);
    input.config.maxBatchRows = 1;
    let completed = false;
    let ranBeforeCompletion = false;
    const pending = parseCodexPage(input).then((page) => {
      completed = true;
      return page;
    });
    const concurrent = new Promise<void>((resolve) =>
      setImmediate(() => {
        ranBeforeCompletion = !completed;
        resolve();
      })
    );
    const page = await pending;
    await concurrent;
    // Row limits trigger journal-reader fallback for this resolved unit.
    expect(page).toBeUndefined();
    expect(ranBeforeCompletion).toBe(true);
  });
});

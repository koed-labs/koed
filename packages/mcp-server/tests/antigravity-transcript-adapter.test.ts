import { describe, expect, it } from "vitest";
import {
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter,
  safeHistoricalCursorParserState
} from "@koed-labs/shared";
import {
  buildAntigravityHistoricalJournalRange,
  buildAntigravityTurnCompletion,
  parseAntigravityTranscriptSegment
} from "../src/antigravity-transcript-adapter.js";

const inputs = {
  absoluteStartOffset: 0,
  lineIndexOffset: 0,
  capturedSessionId: "39bdf04f-2008-4129-a62b-256e1a05ac52",
  externalSessionId: "f73480a1-a5dd-4fa0-ae75-aa2d8ffa4f72",
  sourceFingerprint: "1".repeat(64)
};
const created_at = "2026-12-01T10:02:32Z";
const user = (step_index: number, message: string) => ({
  step_index,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at,
  content: `<USER_REQUEST>\n${message}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nSynthetic context\n</ADDITIONAL_METADATA>`
});
const assistant = (step_index: number, content: string) => ({
  step_index,
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status: "DONE",
  created_at,
  content,
  model: "gemini-synthetic"
});
const jsonl = (...records: Record<string, unknown>[]) =>
  Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join(""));

describe("Antigravity Conversation source Projection input", () => {
  it("keeps the same message identity and turn across batches and replay", () => {
    const userBytes = jsonl(user(0, "Synthetic request \u00e9"));
    const assistantBytes = jsonl(
      { ...assistant(1, "Tool output is not a reply"), type: "GENERIC" },
      assistant(2, "Synthetic reply")
    );
    const full = parseAntigravityTranscriptSegment({
      ...inputs,
      bytes: Buffer.concat([userBytes, assistantBytes])
    });
    const first = parseAntigravityTranscriptSegment({
      ...inputs,
      bytes: userBytes
    });
    const nextInput = {
      ...inputs,
      absoluteStartOffset: first.checkpoint.offset,
      lineIndexOffset: first.checkpoint.lineCount,
      bytes: assistantBytes,
      prior: first.parserState
    };
    const second = parseAntigravityTranscriptSegment(nextInput);
    expect(second).toEqual(parseAntigravityTranscriptSegment(nextInput));
    expect([...first.items, ...second.items]).toEqual(full.items);
    expect(second.checkpoint).toEqual({
      offset: userBytes.length + assistantBytes.length,
      lineCount: 3
    });
    expect(full.items).toMatchObject([
      {
        sourceKind: "antigravity",
        sourceAdapterVersion: "antigravity-cli-transcript-v1",
        externalTurnId: "step:0",
        externalItemId: "step:0",
        rawText: "Synthetic request \u00e9",
        metadata: { actor: "user", transcriptType: "user_message" }
      },
      {
        externalTurnId: "step:0",
        externalItemId: "step:2",
        sourceLineNumber: 2,
        rawText: "Synthetic reply",
        metadata: { actor: "assistant", transcriptType: "agent_message" }
      }
    ]);
  });

  it("does not expose an assistant reply before the next eligible user turn", () => {
    const result = parseAntigravityTranscriptSegment({
      ...inputs,
      absoluteStartOffset: 400,
      lineIndexOffset: 3,
      bytes: jsonl(
        assistant(3, "Responding outside the boundary"),
        user(4, "New question"),
        assistant(5, "New reply")
      )
    });
    expect(result.items.map((item) => item.rawText)).toEqual([
      "New question",
      "New reply"
    ]);
  });

  it.each([antigravityCliSourceAdapter, antigravityAppSourceAdapter])(
    "resumes signed historical ranges using the live source identity for $sourceKind",
    (source) => {
      const prefix = jsonl(user(0, "Original request \u00e9"));
      const suffix = jsonl(
        { ...assistant(1, "Private output"), type: "GENERIC" },
        assistant(2, "Original reply")
      );
      const first = buildAntigravityHistoricalJournalRange({
        ...inputs,
        source,
        bytes: prefix,
        prior: {}
      });
      const second = buildAntigravityHistoricalJournalRange({
        ...inputs,
        source,
        absoluteStartOffset: prefix.length,
        lineIndexOffset: first.sourceLine,
        bytes: suffix,
        prior: safeHistoricalCursorParserState({
          ...first.parserState,
          privateText: "Not parser state"
        }),
        maximumItems: 1
      });
      const live = parseAntigravityTranscriptSegment({
        ...inputs,
        source,
        bytes: Buffer.concat([prefix, suffix])
      });
      expect(first.items).toHaveLength(1);
      expect(second.items).toHaveLength(1);
      expect(second.items[0]).toMatchObject({
        externalTurnId: "step:0",
        canonicalItemKey: live.items[1]!.canonicalItemKey,
        sourceHash: live.items[1]!.sourceHash,
        idempotencyKey: live.items[1]!.idempotencyKey,
        projectionVersion: source.sourceAdapterVersion,
        rawText: "Original reply",
        metadata: {
          transcriptByteOffset: prefix.length + suffix.indexOf(10) + 1,
          transcriptSourceLineNumber: 2
        }
      });
      expect(second.items[0]!.idempotencyKey).toBe(
        `${source.sourceRuntime}:${inputs.externalSessionId}:step:2`
      );
      expect(second.sourceLine).toBe(3);
      expect(() =>
        buildAntigravityHistoricalJournalRange({
          ...inputs,
          source,
          bytes: Buffer.concat([prefix, suffix]),
          maximumItems: 1
        })
      ).toThrow("antigravity_transcript_too_many_items");
    }
  );

  it("rejects a partial record or a record that walks semantic position backward", () => {
    expect(() =>
      parseAntigravityTranscriptSegment({
        ...inputs,
        bytes: jsonl(user(0, "Synthetic request")).subarray(0, -1)
      })
    ).toThrow("antigravity_transcript_segment_incomplete");
    expect(() =>
      parseAntigravityTranscriptSegment({
        ...inputs,
        bytes: jsonl(user(3, "Synthetic request"), assistant(2, "Stale reply"))
      })
    ).toThrow("antigravity_transcript_semantic_steps_not_in_order");
  });
});

it.each([antigravityAppSourceAdapter, antigravityCliSourceAdapter])(
  "retains the verified $sourceKind boundary separately from its outcome",
  (source) => {
    for (const [status, outcome] of [
      ["DONE", "completed"],
      ["ERROR", "failed"],
      ["CANCELED", "cancelled"],
      ["CANCELLED", "cancelled"],
      ["RUNNING", null]
    ] as const) {
      const bytes = jsonl(user(0, "request"), {
        ...assistant(1, "private details"),
        status
      });
      const segment = parseAntigravityTranscriptSegment({
        ...inputs,
        bytes,
        source
      });
      const marker = buildAntigravityTurnCompletion({
        ...inputs,
        source,
        bytes,
        rawCursorState: segment.parserState
      });
      if (!outcome) {
        expect(marker).toBeNull();
        continue;
      }
      expect(marker).toMatchObject({
        sourceEventType: "antigravity_turn_completed",
        observationComponent: "control",
        metadata: { turnOutcome: outcome }
      });
      expect(JSON.stringify(marker)).not.toContain("private details");
      expect(segment.items.length).toBe(status === "DONE" ? 2 : 1);
    }
  }
);

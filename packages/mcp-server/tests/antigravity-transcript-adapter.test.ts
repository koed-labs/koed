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

  it("preserves messages when a single planner record exceeds an entire history page", () => {
    const bytes = jsonl(
      user(0, "Question"),
      {
        ...assistant(1, "Checking"),
        tool_calls: Array(1001).fill({ name: "lookup", args: {} })
      },
      assistant(2, "Done")
    );
    const page = buildAntigravityHistoricalJournalRange({
      ...inputs,
      bytes,
      maximumItems: 1000,
      allowPartialPage: true
    });
    expect(page.pageEndOffset).toBe(bytes.length);
    expect(page.items.map((i) => i.rawText)).toEqual([
      "Question",
      "Checking",
      "Done"
    ]);
    expect(page.items[1]?.metadata.omittedToolItems).toBe(1001);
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

it.each([antigravityCliSourceAdapter, antigravityAppSourceAdapter])(
  "preserves ordered Personal tools and consent boundaries for $sourceRuntime",
  (source) => {
    const calls = {
      ...assistant(1, "Checking"),
      thought: "private",
      tool_calls: [
        {
          name: "run_command",
          id: "a",
          args: { cmd: "example " + "i".repeat(900) + "input tail" },
          internal: "private"
        },
        { name: "inspect", id: "b", args: {} },
        { name: "invalid tool name", args: "private" }
      ]
    };
    const pending = jsonl(user(0, "test"), calls);
    const parsed = parseAntigravityTranscriptSegment({
      ...inputs,
      source,
      bytes: pending
    });
    expect(
      buildAntigravityTurnCompletion({
        ...inputs,
        source,
        bytes: pending,
        rawCursorState: parsed.parserState
      })?.metadata.turnOutcome
    ).toBe("unknown");
    const output = {
      ...assistant(2, "internal"),
      type: "RUN_COMMAND",
      tool_call_id: "a",
      exit_code: 2,
      output: "failed " + "x".repeat(1200) + "output tail"
    };
    const rest = jsonl(
      calls,
      output,
      { ...assistant(3, "private"), type: "GENERIC" },
      assistant(4, "done")
    );
    const bytes = Buffer.concat([jsonl(user(0, "test")), rest]);
    const live = parseAntigravityTranscriptSegment({
      ...inputs,
      source,
      bytes
    });
    const verification = parseAntigravityTranscriptSegment({
      ...inputs,
      source,
      bytes,
      stateOnly: true,
      maximumItems: 0
    });
    expect(verification).toEqual({ ...live, items: [] });
    const toolOnly = parseAntigravityTranscriptSegment({
      ...inputs,
      source,
      bytes: jsonl(user(0, "test"), { ...calls, content: "" }, output),
      stateOnly: true
    });
    expect(toolOnly.items).toEqual([]);
    expect(toolOnly.parserState).toMatchObject({
      userStepIndex: 0,
      lastStepIndex: 2
    });
    const history = buildAntigravityHistoricalJournalRange({
      ...inputs,
      source,
      bytes
    });
    expect(history.items.map((i) => i.canonicalItemKey)).toEqual(
      live.items.map((i) => i.canonicalItemKey)
    );
    expect(live.items.map((i) => i.sourceEventType)).toEqual([
      "user_message",
      "agent_message",
      "tool_call",
      "tool_call",
      "tool_result",
      "agent_message"
    ]);
    expect(new Set(live.items.map((i) => i.externalItemId)).size).toBe(6);
    expect(live.items[2]?.rawText).toContain("example");
    expect(live.items[2]?.rawText).not.toContain("input tail");
    expect(live.items[4]?.rawText).not.toContain("output tail");
    expect(live.items[4]?.metadata).toMatchObject({
      status: "failed",
      exitCode: 2,
      toolCallId: live.items[2]?.metadata.toolCallId
    });
    expect(JSON.stringify(live.items)).not.toContain("private");
    expect(
      parseAntigravityTranscriptSegment({ ...inputs, source, bytes: rest })
        .items
    ).toEqual([]);
    expect(
      parseAntigravityTranscriptSegment({
        ...inputs,
        source,
        bytes: rest,
        prior: parseAntigravityTranscriptSegment({
          ...inputs,
          source,
          bytes: jsonl(user(0, "test"))
        }).parserState,
        captureNotBeforeMs: 0
      }).items
    ).toEqual([]);
    expect(() =>
      buildAntigravityHistoricalJournalRange({
        ...inputs,
        source,
        bytes,
        maximumItems: 3
      })
    ).toThrow("antigravity_transcript_too_many_items");
  }
);

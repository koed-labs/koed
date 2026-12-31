import { expect, it } from "vitest";
import {
  adaptMessages,
  currentClaudeTurn,
  turnBoundaryControl
} from "../src/claude-transcript-adapter.js";
import { parseClaudeTranscriptJournalBytes } from "../src/claude-transcript-parser.js";
import { parsePiSessionJournalBytes } from "../src/pi-session-parser.js";

const base = {
  absoluteStartOffset: 0,
  lineIndexOffset: 0,
  sessionId: "internal",
  externalSessionId: "native",
  sourceFingerprint: "f".repeat(64)
};
const timestamp = "2026-12-01T12:00:00.000Z";
const jsonl = (entry: unknown) => Buffer.from(JSON.stringify(entry) + "\n");
const pi = (message: unknown) =>
  parsePiSessionJournalBytes({
    ...base,
    bytes: jsonl({ type: "message", id: "a", timestamp, message })
  }).items;

it.each([
  ["error", "failed"],
  ["aborted", "cancelled"],
  ["length", "unknown"],
  ["stop", "completed"]
])(
  "keeps a contentless Pi %s boundary and leaves reasoning raw-only",
  (stopReason, turnOutcome) => {
    for (const content of [[], [{ type: "thinking", thinking: "private" }]]) {
      const items = pi({
        role: "assistant",
        content,
        stopReason,
        errorMessage: "private"
      });
      const controls = items.filter((i) => i.projectionStatus === "pending");
      expect(controls).toHaveLength(1);
      expect(controls[0]).toMatchObject({
        observationComponent: "control",
        metadata: { turnOutcome }
      });
      expect(controls[0]?.rawText).toBeUndefined();
      expect(JSON.stringify(controls[0])).not.toContain("private");
    }
  }
);
it("counts only the last Pi block, with input cache and no reasoning double count", () => {
  const message = {
    role: "assistant",
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "x" },
      { type: "text", text: "done" }
    ],
    usage: { input: 5, cacheRead: 1, cacheWrite: 2, output: 4, reasoning: 2 }
  };
  const items = pi(message);
  expect(items[0]?.metadata.transcriptUsage).toBeUndefined();
  expect(items[1]?.metadata).toMatchObject({
    turnOutcome: "completed",
    transcriptUsage: {
      inputTokens: 8,
      cachedInputTokens: 1,
      outputTokens: 4,
      reasoningOutputTokens: 2,
      totalTokens: 12
    }
  });
  expect(
    pi({ ...message, stopReason: "pending" })[1]?.metadata.transcriptUsage
  ).toBeUndefined();
  expect(
    pi({
      ...message,
      usage: { input: -1, output: 1.4, totalTokens: 2 ** 32 }
    })[1]?.metadata.transcriptUsage
  ).toBeUndefined();
});
it.each([
  { input: 10, cacheRead: 3, output: 2 },
  { input: 10, cacheWrite: 3, output: 2 },
  { input: 10, output: 2 },
  { input: 10, output: 2, totalTokens: 21 }
])("keeps incomplete Pi aggregates unknown for %j", (usage) => {
  const [item] = pi({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "done" }],
    usage
  });
  expect(item?.metadata.transcriptUsage).toMatchObject({
    inputTokens: null,
    outputTokens: 2,
    cachedInputTokens: usage.cacheRead ?? null,
    totalTokens: usage.totalTokens ?? null
  });
});

it("distinguishes unsuccessful tools from unsuccessful turns", () => {
  for (const [message, status] of [
    [{ role: "bashExecution", exitCode: 0 }, "completed"],
    [{ role: "bashExecution", exitCode: 7 }, "failed"],
    [{ role: "bashExecution", exitCode: 1, cancelled: true }, "cancelled"],
    [{ role: "toolResult", isError: true }, "failed"],
    [{ role: "toolResult", isError: false }, "completed"],
    [{ role: "toolResult" }, undefined]
  ] as const) {
    const metadata = pi({
      ...message,
      content: [{ type: "text", text: "ok" }]
    })[0]?.metadata;
    expect(metadata?.status).toBe(status);
    expect(metadata?.turnOutcome).toBeUndefined();
  }
});

function claude(
  type: "user" | "assistant",
  message: Record<string, unknown>,
  componentId = "main"
) {
  const entry = {
    type,
    uuid: "question",
    timestamp,
    session_id: "native",
    parent_tool_use_id: null,
    parent_agent_id: null,
    message: { role: type, ...message }
  };
  return [
    parseClaudeTranscriptJournalBytes({
      ...base,
      sourceTransport: "historical_import",
      sourceComponentId: componentId,
      bytes: jsonl(entry)
    }).items,
    adaptMessages({
      messages: [entry],
      sessionId: "native",
      capturedSessionId: "internal",
      cwd: "/example",
      timestamps: new Map([[entry.uuid, timestamp]]),
      observedAt: timestamp,
      minimumMessageIndex: 0,
      componentId
    })
  ];
}
it("extracts Claude tool status and usage consistently across live and history", () => {
  for (const items of claude("user", {
    content: [{ type: "tool_result", is_error: true, content: "failure" }]
  })) {
    expect(items[0]?.metadata.status).toBe("failed");
    expect(items[0]?.metadata.turnOutcome).toBeUndefined();
  }
  const message = {
    id: "response",
    stop_reason: "end_turn",
    usage: {
      input_tokens: 4,
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 2,
      output_tokens: 5
    },
    content: [
      { type: "text", text: "first" },
      { type: "text", text: "second" }
    ]
  };
  const [history, live] = claude("assistant", message);
  expect(history?.[1]?.metadata.transcriptUsage).toEqual(
    live?.[1]?.metadata.transcriptUsage
  );
  for (const items of [history, live]) {
    expect(items?.[0]?.metadata.transcriptUsage).toBeUndefined();
    expect(items?.[1]?.metadata).toMatchObject({
      turnOutcome: "completed",
      transcriptUsage: {
        inputTokens: 7,
        cachedInputTokens: 2,
        outputTokens: 5,
        totalTokens: 12
      }
    });
  }
  for (const items of claude("assistant", message, "sidechain")) {
    expect(items.at(-1)?.metadata.threadKind).toBe("subagent");
    expect(items.at(-1)?.metadata.turnOutcome).toBeUndefined();
  }
  for (const items of claude("assistant", {
    ...message,
    stop_reason: "tool_use"
  })) {
    expect(items.at(-1)?.metadata.turnOutcome).toBeUndefined();
  }
});
it.each([
  ["StopFailure", "failed"],
  ["Stop", "completed"],
  ["SessionEnd", "unknown"]
])(
  "retains Claude %s on the existing hook boundary",
  (hookEventName, turnOutcome) => {
    const control = turnBoundaryControl({
      signal: {
        hookEventName,
        sourceSessionId: "native",
        transcriptPath: "/fixture",
        cwd: "/example"
      },
      capturedSessionId: "internal",
      externalTurnId: "user",
      frontierOffset: 1,
      frontierLine: 1,
      sourceSequence: 999
    });
    expect(control).toMatchObject({
      sourceEventType: "turn_completed",
      metadata: { turnOutcome }
    });
  }
);

it("does not reserve usage for an unfinished Claude response", () => {
  const message = {
    id: "stream",
    stop_reason: null,
    usage: { input_tokens: 3, output_tokens: 1 },
    content: [{ type: "text", text: "partial" }]
  };
  for (const items of claude("assistant", message)) {
    expect(items[0]?.metadata.transcriptUsage).toBeUndefined();
    expect(items[0]?.metadata.turnOutcome).toBeUndefined();
  }
});

it("captures Pi empty tool errors without interpreting the output", () => {
  expect(
    pi({ role: "toolResult", isError: true, content: [] })[0]
  ).toMatchObject({
    sourceEventType: "tool_result",
    metadata: { status: "failed" }
  });
});

it("uses the latest Claude request when an API error precedes the hook", () => {
  const common = {
    session_id: "native",
    parent_agent_id: null,
    parent_tool_use_id: null
  };
  const request = {
    ...common,
    type: "user" as const,
    uuid: "u",
    message: { content: "request" }
  };
  const reply = {
    ...common,
    type: "assistant" as const,
    uuid: "a",
    message: { content: [], stop_reason: "end_turn" }
  };
  const envelopes = new Map([
    ["a", { apiError: true, interrupted: false, exitCode: undefined }]
  ]);
  expect(currentClaudeTurn([request, reply], envelopes)).toEqual({
    id: "u",
    outcome: "failed"
  });
  expect(
    currentClaudeTurn([request, reply, { ...request, uuid: "next" }], envelopes)
  ).toEqual({ id: "next", outcome: undefined });
  const input = {
    messages: [request, reply],
    envelopes,
    sessionId: "native",
    capturedSessionId: "internal",
    cwd: "/example",
    timestamps: new Map([
      ["u", timestamp],
      ["a", timestamp]
    ]),
    observedAt: timestamp,
    minimumMessageIndex: 1,
    componentId: "main"
  };
  expect(adaptMessages(input)).toMatchObject([
    { observationComponent: "control", metadata: { turnOutcome: "failed" } }
  ]);
  expect(adaptMessages({ ...input, managed: true })).toEqual([]);
});

import { rawConversationItemBatches } from "../../../../packages/mcp-server/src/raw-conversation-items.js";
import { describe, expect, it } from "vitest";
import {
  createConversationItemsSchema,
  tokenUsageSchema
} from "./raw-conversation-schemas.js";

const piItem = {
  sessionId: "12345678-1234-4234-8234-123456789abc",
  sourceKind: "pi",
  sourceAdapterVersion: "pi-session-v1",
  sourceTransport: "transcript",
  sourceRecordType: "message",
  rawJson: {},
  sourceHash: "fixture-hash",
  idempotencyKey: "fixture-item"
};

describe("Antigravity transcript item ingestion", () => {
  const item = {
    ...piItem,
    sourceKind: "antigravity",
    sourceAdapterVersion: "antigravity-cli-transcript-v1",
    sourceRecordType: "user_message",
    rawText: "Synthetic Antigravity request"
  };

  it.each(["entries", "depth"])(
    "transports compact tool output exceeding the %s limit",
    (limit) => {
      const output =
        limit === "entries"
          ? Array(50001).fill(0)
          : JSON.parse("[".repeat(65) + "0" + "]".repeat(65));
      const tool = {
        ...item,
        sourceRecordType: "tool_result",
        sourceEventType: "tool_result",
        rawJson: { tool_response: output },
        metadata: { transcriptBlockIndex: 2 },
        projectionStatus: "pending",
        projectionVersion: item.sourceAdapterVersion
      };
      expect(Buffer.byteLength(JSON.stringify({ items: [tool] }))).toBeLessThan(
        180000
      );
      expect(
        createConversationItemsSchema.safeParse({ items: [tool] }).success
      ).toBe(false);
      const chunks = rawConversationItemBatches([tool]).flatMap(
        (items) => createConversationItemsSchema.parse({ items }).items
      );
      expect(
        JSON.parse(chunks.map((chunk) => chunk.transportChunkText).join(""))
          .rawJson
      ).toEqual(tool.rawJson);
    }
  );

  it("accepts the native transcript tuple and rejects mixed source provenance", () => {
    expect(
      createConversationItemsSchema.parse({ items: [item] }).items[0]
    ).toMatchObject(item);
    for (const candidate of [
      { ...item, sourceKind: "codex" },
      { ...item, sourceAdapterVersion: "pi-session-v1" },
      { ...item, sourceTransport: "hook_signal" }
    ]) {
      expect(
        createConversationItemsSchema.safeParse({ items: [candidate] }).success
      ).toBe(false);
    }
  });
});

it("accepts Grok Build CLI usage without admitting transcript uploads", () => {
  const usage = {
    workflowType: "mcp_memory_answer",
    connectorClient: "grok-build",
    sourceRuntime: "grok-build-cli",
    sourceKind: "grok-build-cli",
    sourceAdapterVersion: "grok-build-cli-transcript-v1",
    usageSource: "connector_native",
    totalTokens: 15
  };
  expect(tokenUsageSchema.parse(usage)).toMatchObject(usage);
  expect(
    createConversationItemsSchema.safeParse({
      items: [
        {
          ...piItem,
          sourceKind: usage.sourceKind,
          sourceAdapterVersion: usage.sourceAdapterVersion
        }
      ]
    }).success
  ).toBe(false);
});

describe("Antigravity Memory workflow token usage", () => {
  it("accepts provider-reported LCM call usage with its native identity", () => {
    const usage = {
      workflowType: "lcm_summary",
      lcmNodeId: "12345678-1234-4234-8234-123456789abc",
      sourceRuntime: "antigravity-cli",
      sourceKind: "antigravity",
      sourceAdapterVersion: "antigravity-cli-transcript-v1",
      usageSource: "connector_native",
      usageKind: "turn_delta",
      usageAccuracy: "provider_reported",
      connectorClient: "antigravity",
      model: "fixture-native-model",
      inputTokens: 120,
      outputTokens: 35,
      totalTokens: 155
    };

    expect(tokenUsageSchema.parse(usage)).toMatchObject(usage);
  });
});

describe("Pi transcript item ingestion", () => {
  it.each(["call_abc", "call_abc|fc_def", "call_abc|ctc_def"])(
    "preserves tool call ID %s in a transcript batch",
    (toolCallId) => {
      const result = createConversationItemsSchema.parse({
        items: [piItem, { ...piItem, metadata: { toolCallId } }]
      });
      expect(result.items[1]?.metadata.toolCallId).toBe(toolCallId);
    }
  );

  it.each([
    "call_abc||fc_def",
    "call_abc|",
    "call_abc|fc def",
    "a".repeat(513)
  ])("rejects malformed or oversized tool call IDs (%s)", (toolCallId) => {
    expect(
      createConversationItemsSchema.safeParse({
        items: [{ ...piItem, metadata: { toolCallId } }]
      }).success
    ).toBe(false);
  });

  it("does not allow compound IDs in external session identifiers", () => {
    expect(
      createConversationItemsSchema.safeParse({
        items: [{ ...piItem, externalSessionId: "call_abc|fc_def" }]
      }).success
    ).toBe(false);
  });
});

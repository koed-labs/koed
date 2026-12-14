import { codexCanonicalConversationItemKey } from "@koed-labs/shared";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createConversationItemRepository } from "./conversation-item-repository.js";

describe("Codex subagent activity canonical admission", () => {
  const externalThreadId = "00000000-0000-4000-8000-000000000001";
  const externalTurnId = "turn-1";
  const canonicalStableItemId = "subagent-activity-1";

  it.each([
    {
      sourceAdapterVersion: "codex-transcript-v1",
      sourceTransport: "transcript",
      sourceRecordType: "event_msg",
      sourceEventType: "item_completed",
      rawJson: {
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { id: canonicalStableItemId, type: "SubAgentActivity" }
        }
      }
    },
    {
      sourceAdapterVersion: "codex-transcript-v2",
      sourceTransport: "historical_import",
      sourceRecordType: "event_msg",
      sourceEventType: "item_completed",
      rawJson: {
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { id: canonicalStableItemId, type: "SubAgentActivity" }
        }
      }
    },
    {
      sourceAdapterVersion: "codex-app-server-conversation-v1",
      sourceTransport: "app_server",
      sourceRecordType: "app_server_notification",
      sourceEventType: "item/completed",
      rawJson: {
        method: "item/completed",
        params: {
          item: { id: canonicalStableItemId, type: "subAgentActivity" }
        }
      }
    }
  ] as const)("admits raw activity from $sourceTransport", async (input) => {
    const pool = new pg.Pool();
    const connect = vi.spyOn(pool, "connect");
    const reachedStorage = new Error("Reached storage after validation");
    connect.mockRejectedValue(reachedStorage);
    const repository = createConversationItemRepository(pool);
    const canonicalIdentity = (component: string) => ({
      canonicalItemKey: codexCanonicalConversationItemKey({
        externalThreadId,
        externalTurnId,
        stableItemId: canonicalStableItemId,
        component
      }),
      observationComponent: component
    });
    const capture = {
      ...input,
      sourceKind: "codex",
      externalThreadId,
      externalTurnId,
      canonicalStableItemId,
      sourceHash: "source-hash",
      idempotencyKey: "subagent-activity",
      metadata: { transcriptType: "subAgentActivity" }
    };
    const actor = { userId: externalThreadId };

    await expect(
      repository.createConversationItems(actor, {
        items: [{ ...capture, ...canonicalIdentity("raw") }]
      })
    ).rejects.toBe(reachedStorage);
    await expect(
      repository.createConversationItems(actor, {
        items: [{ ...capture, ...canonicalIdentity("message") }]
      })
    ).rejects.toMatchObject({ code: "canonical_component_mismatch" });
    expect(connect).toHaveBeenCalledTimes(1);
    await pool.end();
  });
});

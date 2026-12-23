import type pg from "pg";
import type { EnvelopeEncryptionProvider } from "@koed-labs/shared";
import { expect, it, vi } from "vitest";
import {
  loadChunkedConversationItem,
  type ChunkedConversationRow
} from "../src/conversation-item-content.js";
import { decryptAuthorizedEncryptedFieldPayload } from "../src/encrypted-payload-repository.js";

vi.mock("../src/encrypted-payload-repository.js", () => ({
  decryptAuthorizedEncryptedFieldPayload: vi.fn()
}));

it("drains encrypted sibling reads before returning a chunk failure to the transaction", async () => {
  const row: ChunkedConversationRow = {
    id: "parent",
    owner_user_id: "owner",
    visibility: "personal",
    session_id: "session",
    turn_id: null,
    source_kind: "codex",
    source_adapter_version: "codex-transcript-v1",
    source_transport: "historical_import",
    logical_source_id: "logical",
    transport_chunk_count: 2,
    transport_chunk_encoding: "conversation-item-json-v1",
    metadata: { transportChunkGroupId: "group" },
    canonical_item_key: "key",
    idempotency_key: "item"
  };
  const chunks = ["failed", "slow"].map((id) => ({
    ...row,
    id,
    projection_source_table: "conversation_item_observations",
    metadata: {
      encryptedConversationItemObservationColumns: [
        "raw_json",
        "transport_chunk_text"
      ]
    }
  }));
  const client = {
    query: vi.fn().mockResolvedValue({ rows: chunks })
  } as unknown as pg.PoolClient;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const events: string[] = [];
  vi.mocked(decryptAuthorizedEncryptedFieldPayload).mockImplementation(
    async (_, __, field) => {
      if (field.sourceId === "failed") throw new Error("decryption failed");
      if (field.sourceColumn === "raw_json") await gate;
      events.push(field.sourceColumn);
      return "chunk";
    }
  );
  const load = loadChunkedConversationItem(
    client,
    {} as EnvelopeEncryptionProvider,
    row
  ).finally(() => events.push("release"));
  const result = expect(load).rejects.toThrow("decryption failed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  resume();
  await result;
  expect(events).toEqual(["raw_json", "transport_chunk_text", "release"]);
});

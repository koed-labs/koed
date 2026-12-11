import { describe, expect, it, vi } from "vitest";
import { readCuratedConversationText } from "../src/curated-memory-conversation-text.js";

describe("Curated Memory User evidence text", () => {
  const codex = {
    type: "event_msg",
    payload: { type: "user_message", message: "Use UTC for release notes." }
  };
  it("reads a captured Codex User message without a separate text column", async () => {
    const decrypt = vi.fn();
    expect(
      await readCuratedConversationText(
        { rawText: null, rawJson: codex, metadata: null },
        decrypt
      )
    ).toBe("Use UTC for release notes.");
    expect(decrypt).not.toHaveBeenCalled();
  });
  it("decrypts protected raw events without using the ciphertext marker as evidence", async () => {
    const decrypt = vi.fn(async () => codex);
    expect(
      await readCuratedConversationText(
        {
          rawText: null,
          metadata: null,
          rawJson: {
            contentEncrypted: true,
            encryptedSourceTable: "conversation_items"
          }
        },
        decrypt
      )
    ).toBe("Use UTC for release notes.");
    expect(decrypt).toHaveBeenCalledExactlyOnceWith("raw_json");
  });
  it("does not substitute raw data when a protected text field cannot be read", async () => {
    const decrypt = vi.fn(async () => undefined);
    expect(
      await readCuratedConversationText(
        {
          rawText: "[encrypted]",
          rawJson: codex,
          metadata: { encryptedConversationItemColumns: ["raw_text"] }
        },
        decrypt
      )
    ).toBe("");
    expect(decrypt).toHaveBeenCalledExactlyOnceWith("raw_text");
  });
});

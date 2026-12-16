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
        { sourceKind: "codex", rawText: null, rawJson: codex, metadata: null },
        decrypt
      )
    ).toBe("Use UTC for release notes.");
    expect(decrypt).not.toHaveBeenCalled();
  });
  it("preserves literal IDE headings in Claude Code evidence", async () => {
    const rawText =
      "# Context from my IDE setup:\n\n## Selected text:\nUse UTC.\n\n## My request for Codex:\nApply this convention.";
    const source = { rawText, rawJson: null, metadata: null };
    expect(
      await readCuratedConversationText(
        { ...source, sourceKind: "claude-code" },
        vi.fn()
      )
    ).toBe(rawText);
    expect(
      await readCuratedConversationText(
        { ...source, sourceKind: "codex" },
        vi.fn()
      )
    ).toBe("Apply this convention.");
  });
  it("decrypts protected raw events without using the ciphertext marker as evidence", async () => {
    const decrypt = vi.fn(async () => codex);
    expect(
      await readCuratedConversationText(
        {
          sourceKind: "codex",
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
          sourceKind: "codex",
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

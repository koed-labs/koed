import { codexIdePromptUserText } from "@koed-labs/core";
import { recordValue } from "./curated-memory-support.js";

type SourceColumn = "raw_text" | "raw_json";

/** Decode an already-authorized User Conversation Item in one place. */
export async function readCuratedConversationText(
  source: {
    rawText: string | null;
    rawJson: unknown;
    metadata: Record<string, unknown> | null;
  },
  decrypt: (column: SourceColumn) => Promise<unknown>
): Promise<string> {
  const encryptedColumns = Array.isArray(
    source.metadata?.encryptedConversationItemColumns
  )
    ? source.metadata.encryptedConversationItemColumns
    : [];
  const encryptedText = encryptedColumns.includes("raw_text");
  const rawText = encryptedText ? await decrypt("raw_text") : source.rawText;
  if (typeof rawText === "string" && rawText.trim())
    return codexIdePromptUserText(rawText).trim();
  if (encryptedText && typeof rawText !== "string") return "";

  const marker = recordValue(source.rawJson, null);
  const encryptedJson =
    encryptedColumns.includes("raw_json") ||
    (marker?.contentEncrypted === true &&
      marker.encryptedSourceTable === "conversation_items");
  const raw = recordValue(
    encryptedJson ? await decrypt("raw_json") : source.rawJson,
    null
  );
  const payload = recordValue(raw?.payload, raw);
  const content =
    (typeof payload?.content === "string" && payload.content.trim()) ||
    (payload?.type === "user_message" &&
      typeof payload.message === "string" &&
      payload.message.trim()) ||
    "";
  return codexIdePromptUserText(content).trim();
}

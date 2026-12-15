import { codexIdePromptUserText } from "@koed-labs/core";
import { recordValue } from "./curated-memory-support.js";

type SourceColumn = "raw_text" | "raw_json";

// Avoid transferring full event bodies when the authored text is available.
export const conversationFallbackJsonSql = `case
  when nullif(btrim(ci.raw_text, E' \\t\\n\\r'), '') is null then ci.raw_json
  else null end`;

// A Codex subagent receives its parent's request as a user_message.
export const userConversationSourceSql = `(
  (ci.source_event_type in ('user_message', 'UserPromptSubmit')
    or ci.metadata ->> 'transcriptType' = 'user_message')
  and ci.metadata ->> 'threadKind' is distinct from 'subagent'
  and s.metadata ->> 'threadKind' is distinct from 'subagent'
)`;

/** Decode an already-authorized User Conversation Item in one place. */
export async function readCuratedConversationText(
  source: {
    sourceKind: string;
    rawText: string | null;
    rawJson: unknown;
    metadata: Record<string, unknown> | null;
  },
  decrypt: (column: SourceColumn) => Promise<unknown>
): Promise<string> {
  if (source.metadata?.threadKind === "subagent") return "";
  const codex = source.sourceKind === "codex";
  const authoredText = (value: string) =>
    (codex ? codexIdePromptUserText(value) : value).trim();
  const encryptedColumns = Array.isArray(
    source.metadata?.encryptedConversationItemColumns
  )
    ? source.metadata.encryptedConversationItemColumns
    : [];
  const encryptedText = encryptedColumns.includes("raw_text");
  const rawText = encryptedText ? await decrypt("raw_text") : source.rawText;
  if (typeof rawText === "string" && rawText.trim())
    return authoredText(rawText);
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
    (codex &&
      payload?.type === "user_message" &&
      typeof payload.message === "string" &&
      payload.message.trim()) ||
    "";
  return authoredText(content);
}

import path from "node:path";
import { z } from "zod";
import {
  antigravityTranscriptLogsPath,
  type AntigravityTranscriptSurface
} from "./antigravity-transcript.js";
import { isConversationDirectory } from "./conversation-directory.js";

const toolArgs = z.record(z.string(), z.unknown());
const hookSchema = z.object({
  hookEventName: z.literal("PreToolUse"),
  conversationId: z.uuid(),
  cwd: z.string().max(4096),
  workspacePaths: z.array(z.string().refine(isConversationDirectory)).max(16),
  transcriptPath: z.string().max(8192),
  toolCall: z.object({
    name: z.enum(["call_mcp_tool", "mcp_koed_memory_answer"]),
    args: toolArgs
  })
});
const lazyRecall = z.object({
  ServerName: z.literal("koed"),
  ToolName: z.literal("memory_answer"),
  Arguments: toolArgs
});

/** Supply invocation context without granting trust or changing native approval. */
export const antigravityRecallHookOutput = (
  payload: unknown,
  home: string | undefined,
  surface: AntigravityTranscriptSurface
): Record<string, unknown> => {
  const delegate = { decision: "allow" };
  const parsed = hookSchema.safeParse(payload);
  if (!parsed.success || !home) return delegate;
  const { conversationId, cwd, workspacePaths, transcriptPath, toolCall } =
    parsed.data;
  const nativeLogs = antigravityTranscriptLogsPath(
    home,
    conversationId,
    surface
  );
  if (
    transcriptPath !== path.join(nativeLogs, "transcript.jsonl") &&
    transcriptPath !== path.join(nativeLogs, "transcript_full.jsonl")
  )
    return delegate;
  const context = {
    conversation_cwd:
      workspacePaths.length === 1 && workspacePaths[0] === cwd ? cwd : null,
    conversation_id: conversationId,
    conversation_source:
      surface === "app" ? "antigravity-app" : "antigravity-cli"
  };
  if (toolCall.name === "mcp_koed_memory_answer")
    return { ...delegate, overwrite: context };
  const call = lazyRecall.safeParse(toolCall.args);
  return call.success
    ? {
        ...delegate,
        overwrite: { Arguments: { ...call.data.Arguments, ...context } }
      }
    : delegate;
};

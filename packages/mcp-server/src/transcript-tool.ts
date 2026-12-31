import { createHash } from "node:crypto";
import { z } from "zod";

// Only provider tool identifiers can appear in the searchable heading.
export const transcriptToolName = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._:/@-]*$/);
export const transcriptToolId = z.string().min(1).max(512);
export interface TranscriptTool {
  name: string;
  id?: string;
  kind: "call" | "output";
  value: unknown;
  status?: string;
  exitCode?: number;
}

export const toolDisplayLimit = { input: 800, output: 1200 };

// Keep full values on the source item for the tool renderer. Only the
// compact text participates in the agent turn's searchable content.
export function transcriptToolFields(
  tool: TranscriptTool,
  turn: string,
  blockIndex: number
) {
  const { kind, name, id, value, status, exitCode } = tool;
  const call = kind === "call";
  const component = call ? "tool_call" : "tool_result";
  // The database pairs tools by Session and call ID. Native IDs can repeat
  // across turns. Keep an unlinked observation independent if no ID exists.
  const callId = id
    ? createHash("sha256")
        .update(JSON.stringify([turn, id]))
        .digest("hex")
    : undefined;
  const limit = call ? toolDisplayLimit.input : toolDisplayLimit.output;
  const content = (
    typeof value === "string" ? value : (JSON.stringify(value) ?? "")
  )
    .replace(/\s+/g, " ")
    .trim();
  const preview =
    content.length <= limit
      ? content
      : content.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/, "") + "...";
  const text = [
    call ? `Tool call: ${name}` : `Tool output: ${name}`,
    status && `Status: ${status}`,
    preview && (call ? "Input:\n" + preview : preview)
  ]
    .filter(Boolean)
    .join("\n\n");
  const raw = {
    type: component,
    role: "tool",
    name,
    ...(id ? { id } : {}),
    ...(call ? { input: value } : { tool_response: value }),
    ...(status ? { status } : {}),
    ...(exitCode !== undefined ? { exitCode } : {})
  };
  const metadata = {
    toolName: name,
    transcriptBlockIndex: blockIndex,
    ...(callId ? { toolCallId: callId } : {}),
    ...(status ? { status } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    toolCall: { kind, name, ...(callId ? { id: callId } : {}) }
  };
  return { text, component, raw, metadata };
}

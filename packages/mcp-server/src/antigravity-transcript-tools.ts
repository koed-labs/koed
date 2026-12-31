import { z } from "zod";
import { toolResultMetadata } from "./transcript-observations.js";
import {
  transcriptToolId,
  transcriptToolName,
  type TranscriptTool
} from "./transcript-tool.js";

const call = z.object({
  name: transcriptToolName,
  id: transcriptToolId.optional(),
  args: z.unknown()
});
const step = z.object({
  step_index: z.int().nonnegative().max(2_147_483_647),
  created_at: z.iso.datetime({ offset: true }),
  type: z.enum(["PLANNER_RESPONSE", "RUN_COMMAND", "TOOL_RESULT"]),
  source: z.enum(["MODEL", "TOOL"]),
  status: z.enum(["DONE", "ERROR", "CANCELED", "CANCELLED"]),
  tool_calls: z.array(z.unknown()).optional(),
  tool_call_id: transcriptToolId.optional(),
  tool_name: transcriptToolName.optional(),
  exit_code: z.int().optional(),
  content: z.string().optional(),
  output: z.unknown().optional()
});

// Personal Projection only. The Team derivative uses the visible-message
// parser, which never returns native tool fields.
export function antigravityTranscriptTools(record: unknown, stateOnly = false) {
  const parsed = step.safeParse(record);
  if (!parsed.success) return;
  const s = parsed.data;
  const tools: TranscriptTool[] = [];
  const activity = {
    stepIndex: s.step_index,
    eventTime: new Date(s.created_at).toISOString(),
    tools
  };
  if (s.type === "PLANNER_RESPONSE") {
    if (s.source !== "MODEL" || s.status !== "DONE") return;
    for (const item of s.tool_calls ?? []) {
      const result = call.safeParse(item);
      if (result.success) {
        if (stateOnly) return activity;
        const { id, name, args } = result.data;
        tools.push({ kind: "call", name, id, value: args });
      }
    }
  } else {
    const name = s.type === "RUN_COMMAND" ? "run_command" : s.tool_name;
    // A generic step or a command description alone is not an output.
    const value =
      s.output ?? (s.type === "TOOL_RESULT" ? s.content : undefined);
    if (!name || (value === undefined && s.exit_code === undefined)) return;
    if (stateOnly) return activity;
    tools.push({
      kind: "output",
      name,
      id: s.tool_call_id,
      value: value ?? "",
      ...toolResultMetadata(
        s.status === "ERROR",
        s.exit_code,
        s.status === "CANCELED" || s.status === "CANCELLED"
      )
    });
  }
  if (tools.length) return activity;
}

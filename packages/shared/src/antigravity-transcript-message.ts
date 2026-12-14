import { z } from "zod";

const stepSchema = z.object({
  step_index: z.number().int().nonnegative().max(2_147_483_647),
  source: z.string(),
  type: z.string(),
  status: z.string(),
  created_at: z.string().datetime({ offset: true }),
  content: z.string().max(2_000_000),
  model: z.string().min(1).max(512).optional()
});

export interface AntigravityTranscriptMessage {
  stepIndex: number;
  actor: "user" | "assistant";
  eventTime: string;
  text: string;
  model?: string;
}

const userRequestStart = "<USER_REQUEST>\n";
const userRequestEnd = "\n</USER_REQUEST>";
const metadataStart = "\n<ADDITIONAL_METADATA>\n";

const readUserRequest = (content: string): string | null => {
  if (!content.startsWith(userRequestStart)) return null;
  const withMetadata = content.lastIndexOf(userRequestEnd + metadataStart);
  const end =
    withMetadata >= 0
      ? withMetadata
      : content.endsWith(userRequestEnd)
        ? content.length - userRequestEnd.length
        : -1;
  if (end < userRequestStart.length) return null;
  return content.slice(userRequestStart.length, end);
};

// CLI 1.5.21 places user text inside an envelope that also carries system
// metadata. Only copy the request and visible model text, never the raw step.
export const parseAntigravityTranscriptMessage = (
  value: unknown
): AntigravityTranscriptMessage | null => {
  const parsed = stepSchema.safeParse(value);
  if (!parsed.success || parsed.data.status !== "DONE") return null;
  const step = parsed.data;
  const eventTime = new Date(step.created_at).toISOString();
  if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
    const text = readUserRequest(step.content);
    return text?.trim()
      ? { stepIndex: step.step_index, actor: "user", text, eventTime }
      : null;
  }
  if (
    step.type === "PLANNER_RESPONSE" &&
    step.source === "MODEL" &&
    step.content.trim()
  ) {
    return {
      stepIndex: step.step_index,
      actor: "assistant",
      text: step.content,
      eventTime,
      ...(step.model ? { model: step.model } : {})
    };
  }
  return null;
};

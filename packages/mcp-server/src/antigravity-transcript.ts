import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const nativeSessionId = z.uuid();
const transcriptRoots = {
  app: "antigravity",
  cli: "antigravity-cli"
} as const;
export type AntigravityTranscriptSurface = keyof typeof transcriptRoots;

export const antigravityTranscriptLogsPath = (
  home: string,
  sessionId: string,
  surface: AntigravityTranscriptSurface
) =>
  path.join(
    home,
    ".gemini",
    transcriptRoots[surface],
    "brain",
    sessionId,
    ".system_generated",
    "logs"
  );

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

const missingTranscript = (error: unknown) =>
  ["ENOENT", "ENOTDIR", "ELOOP"].includes(
    (error as NodeJS.ErrnoException).code ?? ""
  );

/** The watcher selects a known file, never a path supplied by a hook. */
export const openAntigravityTranscript = async (
  home: string,
  sessionId: string,
  surface: AntigravityTranscriptSurface
): Promise<FileHandle | null> => {
  if (!path.isAbsolute(home) || !nativeSessionId.safeParse(sessionId).success)
    return null;
  try {
    const target = path.join(
      antigravityTranscriptLogsPath(await realpath(home), sessionId, surface),
      "transcript.jsonl"
    );
    if ((await realpath(target)) !== target) return null;
    const observed = await lstat(target);
    if (!observed.isFile()) return null;
    const file = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const opened = await file.stat();
      if (
        opened.isFile() &&
        opened.dev === observed.dev &&
        opened.ino === observed.ino
      ) {
        return file;
      }
    } catch (error) {
      await file.close();
      throw error;
    }
    await file.close();
    return null;
  } catch (error) {
    if (missingTranscript(error)) return null;
    throw error;
  }
};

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

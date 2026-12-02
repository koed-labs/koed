import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
export { parseAntigravityTranscriptMessage } from "@koed-labs/shared";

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

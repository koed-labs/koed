import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { openAntigravityTranscript } from "./antigravity-transcript.js";

const absolutePath = z
  .string()
  .max(4096)
  .refine((value) => path.isAbsolute(value) && !value.includes("\0"));
const observationSchema = z.object({
  sessionId: z.uuid(),
  cwd: absolutePath,
  sourceEndOffset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  revision: z.number().int().nonnegative()
});
const hookSchema = z.object({
  conversationId: z.uuid(),
  cwd: absolutePath,
  workspacePaths: z.tuple([absolutePath]),
  transcriptPath: absolutePath,
  hookEventName: z.literal("Stop"),
  fullyIdle: z.literal(true)
});
const signalDirectory = (koedHome: string) =>
  path.join(koedHome, "runtime", "antigravity-app-capture");
const signalName = /^[a-f0-9-]{36}\.json$/;

export const recordAntigravityAppCapture = async (
  koedHome: string,
  home: string,
  revision: number,
  payload: unknown
): Promise<boolean> => {
  const parsed = hookSchema.safeParse(payload);
  if (!parsed.success) return false;
  const { conversationId, cwd, workspacePaths, transcriptPath } = parsed.data;
  const root = await realpath(home);
  const logs = path.join(
    root,
    ".gemini",
    "antigravity",
    "brain",
    conversationId,
    ".system_generated",
    "logs"
  );
  if (
    transcriptPath !== path.join(logs, "transcript_full.jsonl") &&
    transcriptPath !== path.join(logs, "transcript.jsonl")
  )
    return false;
  const folder = await realpath(cwd);
  if (
    folder !== (await realpath(workspacePaths[0])) ||
    !(await lstat(folder)).isDirectory()
  )
    return false;
  const transcript = await openAntigravityTranscript(
    root,
    conversationId,
    "app"
  );
  if (!transcript) return false;
  let sourceEndOffset: number;
  try {
    sourceEndOffset = (await transcript.stat()).size;
  } finally {
    await transcript.close();
  }
  const directory = signalDirectory(koedHome);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = path.join(directory, `${randomUUID()}.json`);
  const temporary = `${destination}.tmp`;
  try {
    await writeFile(
      temporary,
      JSON.stringify({
        sessionId: conversationId,
        cwd: folder,
        revision,
        sourceEndOffset
      }),
      {
        flag: "wx",
        mode: 0o600
      }
    );
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return true;
};

export const listAntigravityAppCaptureSignals = async (
  koedHome: string
): Promise<string[]> => {
  const directory = signalDirectory(koedHome);
  try {
    const entries = await opendir(directory);
    const files: string[] = [];
    for await (const entry of entries) {
      if (!entry.isFile() || !signalName.test(entry.name)) continue;
      files.push(path.join(directory, entry.name));
      if (files.length >= 256) break;
    }
    return files;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

export const readAntigravityAppCaptureSignal = async (file: string) => {
  try {
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const state = await handle.stat();
      if (!state.isFile() || state.size > 8192) return null;
      try {
        return observationSchema.parse(
          JSON.parse(await handle.readFile("utf8"))
        );
      } catch {
        return null;
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (
      ["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return null;
    throw error;
  }
};

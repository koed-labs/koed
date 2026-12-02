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
import {
  antigravityAppWorkspacePathsSchema,
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter
} from "@koed-labs/shared";
import { z } from "zod";
import { resolveCaptureFolderObservation } from "./capture-repository-context.js";
import { isAntigravityMemoryWorkspace } from "./antigravity-memory-workspace.js";
import {
  openAntigravityTranscript,
  type AntigravityTranscriptSurface
} from "./antigravity-transcript.js";
import {
  antigravityObservedTurnSchema,
  observeAntigravityTurn
} from "./antigravity-transcript-range.js";

const absolutePath = z
  .string()
  .max(4096)
  .refine((value) => path.isAbsolute(value) && !value.includes("\0"));
const observationSchema = z
  .object({
    sessionId: z.uuid(),
    cwd: absolutePath.optional(),
    workspacePaths: antigravityAppWorkspacePathsSchema.optional(),
    turn: antigravityObservedTurnSchema,
    revision: z.number().int().nonnegative()
  })
  .refine(
    ({ cwd, workspacePaths }) =>
      !workspacePaths || (cwd !== undefined && workspacePaths.includes(cwd))
  );
const hookIdentity = z.object({
  conversationId: z.uuid(),
  cwd: z.union([z.literal(""), absolutePath]),
  workspacePaths: z.array(absolutePath).max(16),
  transcriptPath: absolutePath
});
const hookSchema = z.discriminatedUnion("hookEventName", [
  hookIdentity.extend({ hookEventName: z.literal("SessionStart") }),
  hookIdentity.extend({
    hookEventName: z.literal("Stop"),
    fullyIdle: z.literal(true)
  })
]);
const signalDirectory = (
  koedHome: string,
  surface: AntigravityTranscriptSurface
) => path.join(koedHome, "runtime", `antigravity-${surface}-capture`);
const signalName = /^[a-f0-9-]{36}\.json$/;

export const recordAntigravityCapture = async (
  koedHome: string,
  home: string,
  revision: number,
  payload: unknown,
  surface: AntigravityTranscriptSurface,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> => {
  const parsed = hookSchema.safeParse(payload);
  if (!parsed.success) return false;
  const { conversationId, cwd, workspacePaths, transcriptPath } = parsed.data;
  const root = await realpath(home);
  const logs = path.join(
    root,
    ".gemini",
    surface === "app" ? "antigravity" : "antigravity-cli",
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
  if ((workspacePaths.length === 0) !== (cwd === "")) return false;
  const folder = cwd ? await realpath(cwd) : undefined;
  const folders = [
    ...new Set(
      await Promise.all(
        workspacePaths.map(async (entry) => {
          const resolved = await realpath(entry);
          if (!(await lstat(resolved)).isDirectory())
            throw new Error("antigravity_app_workspace_not_folder");
          return resolved;
        })
      )
    )
  ].sort();
  if (folder && !folders.includes(folder)) return false;
  if (folders.some(isAntigravityMemoryWorkspace)) return false;
  // CLI capture has one recorded Folder from ACP. Do not publish a sync
  // checkpoint for a scope that ACP cannot establish.
  if (surface === "cli" && (!folder || folders.length !== 1)) return false;
  if (parsed.data.hookEventName === "SessionStart") {
    if (!folder) return false;
    await resolveCaptureFolderObservation({
      cwd: folder,
      env: { ...env, KOED_HOME: koedHome },
      sourceKind:
        surface === "app"
          ? antigravityAppSourceAdapter.sourceKind
          : antigravityCliSourceAdapter.sourceKind,
      externalSessionId: conversationId,
      newConversation: true
    });
    return true;
  }
  const transcript = await openAntigravityTranscript(
    root,
    conversationId,
    surface
  );
  if (!transcript) return false;
  let turn;
  try {
    const observed = await transcript.stat();
    turn = await observeAntigravityTurn(transcript, observed.size);
    const checked = await transcript.stat();
    if (
      !turn ||
      checked.size !== observed.size ||
      checked.mtimeMs !== observed.mtimeMs
    )
      return false;
  } finally {
    await transcript.close();
  }
  const directory = signalDirectory(koedHome, surface);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = path.join(directory, `${randomUUID()}.json`);
  const temporary = `${destination}.tmp`;
  try {
    await writeFile(
      temporary,
      JSON.stringify({
        sessionId: conversationId,
        cwd: folder,
        ...(folders.length > 1 ? { workspacePaths: folders } : {}),
        revision,
        turn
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

export const listAntigravityCaptureSignals = async (
  koedHome: string,
  surface: AntigravityTranscriptSurface
): Promise<string[]> => {
  const directory = signalDirectory(koedHome, surface);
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

export const readAntigravityCaptureSignal = async (file: string) => {
  try {
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const state = await handle.stat();
      if (!state.isFile() || state.size > 96 * 1024) return null;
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

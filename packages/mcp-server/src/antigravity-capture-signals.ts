import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { lstat, mkdir, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "@koed-labs/server";
import {
  antigravityWorkspacePathsSchema,
  antigravityAppSourceAdapter,
  antigravityCliSourceAdapter
} from "@koed-labs/shared";
import { z } from "zod";
import { resolveCaptureFolderObservation } from "./capture-repository-context.js";
import { isAntigravityMemoryWorkspace } from "./antigravity-memory-workspace.js";
import {
  antigravityTranscriptLogsPath,
  openAntigravityTranscript,
  type AntigravityTranscriptSurface
} from "./antigravity-transcript.js";
import {
  antigravityObservedTurnSchema,
  observeAntigravityTurnWithRequest
} from "./antigravity-transcript-range.js";

const absolutePath = z
  .string()
  .max(4096)
  .refine((value) => path.isAbsolute(value) && !value.includes("\0"));
const observationSchema = z
  .object({
    scopeVersion: z.literal(1),
    sessionId: z.uuid(),
    cwd: absolutePath.optional(),
    workspacePaths: antigravityWorkspacePathsSchema.optional(),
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
    hookEventName: z.literal("PreInvocation"),
    invocationNum: z.number().int().nonnegative()
  }),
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
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const invocationScopeSchema = z.object({
  revision: z.number().int().nonnegative(),
  requestDigest: digest,
  requestOffset: z.number().int().nonnegative(),
  scopeDigest: digest,
  conflicted: z.boolean()
});
type InvocationScope = z.infer<typeof invocationScopeSchema>;

const writeCaptureMetadata = (file: string, value: unknown): void => {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), {
      flag: "wx",
      mode: 0o600
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
};

const readInvocationScope = (file: string) => {
  let fd;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024) return null;
    return invocationScopeSchema.parse(JSON.parse(readFileSync(fd, "utf8")));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

const recordInvocationScope = (
  file: string,
  next: InvocationScope,
  invocationNum: number
) =>
  withFileLock(file, () => {
    const previous = readInvocationScope(file);
    if (
      previous &&
      (previous.revision > next.revision ||
        (previous.revision === next.revision &&
          previous.requestOffset > next.requestOffset))
    )
      return;
    const sameRequest =
      previous?.revision === next.revision &&
      previous.requestOffset === next.requestOffset &&
      previous.requestDigest === next.requestDigest;
    const scope = sameRequest
      ? {
          ...previous,
          conflicted:
            previous.conflicted || previous.scopeDigest !== next.scopeDigest
        }
      : { ...next, conflicted: invocationNum !== 0 };
    writeCaptureMetadata(file, scope);
  });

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
  const logs = antigravityTranscriptLogsPath(root, conversationId, surface);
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
            throw new Error("antigravity_workspace_not_folder");
          return resolved;
        })
      )
    )
  ].sort();
  if (folder && !folders.includes(folder)) return false;
  if (folders.some(isAntigravityMemoryWorkspace)) return false;
  // A CLI source must match its separately recorded ACP working Folder.
  if (surface === "cli" && !folder) return false;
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
  let observation;
  try {
    const observed = await transcript.stat();
    observation = await observeAntigravityTurnWithRequest(
      transcript,
      observed.size
    );
    const checked = await transcript.stat();
    if (
      !observation ||
      checked.size !== observed.size ||
      checked.mtimeMs !== observed.mtimeMs
    )
      return false;
  } finally {
    await transcript.close();
  }
  const { turn, requestDigest } = observation;
  const invocationScope = {
    revision,
    requestDigest,
    requestOffset: turn.startOffset,
    scopeDigest: createHash("sha256")
      .update(JSON.stringify([folder ?? null, folders]))
      .digest("hex"),
    conflicted: false
  };
  const scopeFile = path.join(
    koedHome,
    "runtime",
    `antigravity-${surface}-invocations`,
    `${conversationId}.json`
  );
  if (parsed.data.hookEventName === "PreInvocation") {
    recordInvocationScope(
      scopeFile,
      invocationScope,
      parsed.data.invocationNum
    );
    return true;
  }
  const directory = signalDirectory(koedHome, surface);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return withFileLock(scopeFile, () => {
    const observedScope = readInvocationScope(scopeFile);
    if (
      !observedScope ||
      observedScope.conflicted ||
      observedScope.revision !== invocationScope.revision ||
      observedScope.requestOffset !== invocationScope.requestOffset ||
      observedScope.requestDigest !== invocationScope.requestDigest ||
      observedScope.scopeDigest !== invocationScope.scopeDigest
    )
      return false;
    writeCaptureMetadata(path.join(directory, `${randomUUID()}.json`), {
      scopeVersion: 1,
      sessionId: conversationId,
      cwd: folder,
      ...(folders.length > 1 ? { workspacePaths: folders } : {}),
      revision,
      turn
    });
    return true;
  });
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

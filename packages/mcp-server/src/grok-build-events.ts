import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { grokBuildSourceAdapters } from "@koed-labs/shared";
import {
  grokBuildBoundary,
  grokBuildDigest,
  grokBuildTranscriptPath,
  grokBuildTurnLimit,
  type GrokBuildInstallation,
  type GrokBuildTranscript,
  type GrokBuildBoundary
} from "./grok-build-transcript.js";

// A hook reports the primary Folder even for a CLI session with --add-dir.
// Check the native session at both ends. A later metadata snapshot alone
// cannot establish the scope of earlier turns.
const cliSession = z.object({
  schemaVersion: z.literal(1),
  origin: z.literal("host-native"),
  sessionId: z.uuid(),
  workspacePaths: z.tuple([z.string()]),
  createdAtMs: z.int().positive().optional(),
  updatedAtMs: z.int().positive().optional()
});
export async function readGrokBuildCliSession(
  profile: string,
  sessionId: string
) {
  if (!z.uuid().safeParse(sessionId).success) return null;
  const target = path.join(
    profile,
    "agent-host",
    "sessions",
    sessionId,
    "meta.json"
  );
  if ((await realpath(target)) !== target) return null;
  const file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const before = await file.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size < 1n ||
      before.size > 65536n
    )
      return null;
    const bytes = Buffer.alloc(Number(before.size));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const after = await lstat(target, { bigint: true });
    if (
      bytesRead !== bytes.length ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.ctimeNs !== before.ctimeNs ||
      (await realpath(target)) !== target
    )
      return null;
    const session = cliSession.safeParse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    );
    return session.success && session.data.sessionId === sessionId
      ? session.data
      : null;
  } finally {
    await file.close();
  }
}

async function matchesCliSession(source: GrokBuildTranscript) {
  const session = await readGrokBuildCliSession(
    source.profile,
    source.sessionId
  );
  return session?.workspacePaths[0] === source.folder;
}

const nativePath = z.string().min(1).max(4096);
const text = z.string().min(1).max(grokBuildTurnLimit);
const cli = z.object({
  sessionId: z.uuid(),
  session_id: z.uuid(),
  promptId: z.uuid(),
  cwd: nativePath,
  workspaceRoot: nativePath
});
const desktop = z.object({
  conversation_id: z.uuid(),
  session_id: z.uuid(),
  generation_id: z.uuid(),
  workspace_roots: z.tuple([nativePath]),
  cursor_version: z.string().min(1)
});

const cliEvent = z.discriminatedUnion("hook_event_name", [
  cli.extend({
    hook_event_name: z.literal("UserPromptSubmit"),
    prompt: text,
    transcriptPath: nativePath.optional(),
    transcript_path: nativePath.optional()
  }),
  cli.extend({
    hook_event_name: z.literal("Stop"),
    reason: z.literal("end_turn"),
    lastAssistantMessage: text,
    transcriptPath: nativePath,
    transcript_path: nativePath
  })
]);
const desktopEvent = z.discriminatedUnion("hook_event_name", [
  desktop.extend({
    hook_event_name: z.literal("beforeSubmitPrompt"),
    prompt: text,
    // Desktop 3.34.23 sends null before it creates the first transcript.
    transcript_path: nativePath
      .nullish()
      .transform((value) => value ?? undefined)
  }),
  desktop.extend({
    hook_event_name: z.literal("stop"),
    status: z.literal("completed"),
    transcript_path: nativePath
  })
]);

export interface GrokBuildRegistration {
  installation: GrokBuildInstallation;
  profile: string;
  revision: number;
  // Obtained from the verified local device identity, never the hook.
  deviceInstanceId: string;
}

// Captured Session creation converges on owner and external ID. Qualify
// native IDs before both registration and Recall, without exposing the path.
export function grokBuildExternalSessionId(
  source: Pick<
    GrokBuildRegistration,
    "installation" | "profile" | "deviceInstanceId"
  > & { sessionId: string }
) {
  const scope = grokBuildDigest(
    JSON.stringify([source.deviceInstanceId, source.profile])
  );
  return [
    grokBuildSourceAdapters[source.installation].sourceKind,
    scope,
    source.sessionId
  ].join(":");
}

function decode(installation: GrokBuildInstallation, payload: unknown) {
  if (installation === "cli") {
    const result = cliEvent.safeParse(payload);
    if (!result.success) return null;
    const event = result.data;
    if (
      event.sessionId !== event.session_id ||
      event.cwd !== event.workspaceRoot ||
      event.transcriptPath !== event.transcript_path
    )
      return null;
    return {
      sessionId: event.sessionId,
      turnId: event.promptId,
      folder: event.cwd,
      event
    };
  }
  const result = desktopEvent.safeParse(payload);
  if (!result.success) return null;
  const event = result.data;
  if (event.session_id !== event.conversation_id) return null;
  return {
    sessionId: event.conversation_id,
    turnId: event.generation_id,
    folder: event.workspace_roots[0],
    event
  };
}

interface Identity extends GrokBuildTranscript, GrokBuildRegistration {
  turnId: string;
}
export interface GrokBuildRequest extends Identity {
  kind: "request";
  promptDigest: string;
  start: GrokBuildBoundary | null;
}
export interface GrokBuildCompletion extends Identity {
  kind: "completion";
  answerDigest?: string;
  end: GrokBuildBoundary;
}

async function observe(
  registration: GrokBuildRegistration,
  payload: unknown
): Promise<GrokBuildRequest | GrokBuildCompletion | null> {
  const decoded = decode(registration.installation, payload);
  if (
    !decoded ||
    !Number.isSafeInteger(registration.revision) ||
    registration.revision < 1 ||
    !z.uuid().safeParse(registration.deviceInstanceId).success
  )
    return null;
  const { event, sessionId, turnId, folder } = decoded;
  const identity = {
    installation: registration.installation,
    profile: registration.profile,
    revision: registration.revision,
    deviceInstanceId: registration.deviceInstanceId,
    sessionId,
    turnId,
    folder
  };
  const target = grokBuildTranscriptPath(identity);
  if (
    !target ||
    (await realpath(folder)) !== folder ||
    !(await lstat(folder)).isDirectory()
  )
    return null;
  if (
    registration.installation === "cli" &&
    !(await matchesCliSession(identity))
  )
    return null;
  const boundary =
    event.transcript_path === undefined
      ? null
      : await grokBuildBoundary(identity, event.transcript_path);
  if (event.transcript_path !== undefined && !boundary) return null;
  if ("prompt" in event) {
    // CLI can pre-create an empty file without reporting its path.
    // The CLI replaces it on write. Only the zero-length boundary is stable.
    if (!boundary) {
      try {
        await lstat(target);
        const initial = await grokBuildBoundary(identity, target);
        if (initial?.offset !== 0) return null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return {
      ...identity,
      kind: "request",
      promptDigest: grokBuildDigest(event.prompt),
      start: boundary
    };
  }
  if (!boundary) return null;
  return {
    ...identity,
    kind: "completion",
    end: boundary,
    ...("lastAssistantMessage" in event
      ? { answerDigest: grokBuildDigest(event.lastAssistantMessage) }
      : {})
  };
}

/** Call only with an active, independently verified registration. No transcript bytes enter a signal. */
export async function observeGrokBuildEvent(
  registration: GrokBuildRegistration,
  payload: unknown
) {
  try {
    return await observe(registration, payload);
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error as NodeJS.ErrnoException).code ===
        "ERR_ENCODING_INVALID_ENCODED_DATA" ||
      ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(
        (error as NodeJS.ErrnoException).code ?? ""
      )
    )
      return null;
    throw error;
  }
}

export function matchGrokBuildTurn(
  request: GrokBuildRequest,
  completion: GrokBuildCompletion
) {
  const { start } = request;
  const { end, answerDigest } = completion;
  const length = end.offset - (start?.offset ?? 0);
  if (
    request.installation !== completion.installation ||
    request.profile !== completion.profile ||
    request.revision !== completion.revision ||
    request.deviceInstanceId !== completion.deviceInstanceId ||
    request.sessionId !== completion.sessionId ||
    request.turnId !== completion.turnId ||
    request.folder !== completion.folder ||
    (request.installation === "desktop" &&
      start &&
      start.fileId !== end.fileId) ||
    length < 1 ||
    length > grokBuildTurnLimit
  )
    return null;
  return {
    ...request,
    externalSessionId: grokBuildExternalSessionId(request),
    end,
    answerDigest
  };
}

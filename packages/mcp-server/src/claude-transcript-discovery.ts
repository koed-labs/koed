import { createReadStream, mkdirSync } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";

import { newlineTerminatedTranscriptBoundary } from "./codex-transcript-journal.js";
import { claudeTranscriptRecordTimestamp } from "./claude-transcript-parser.js";
import type { ClaudeTranscriptWatcherSignal } from "./claude-transcript-watcher-signal.js";
import type { ClaudeWatcherState } from "./claude-transcript-types.js";
import {
  claudeEnvelope,
  type ClaudeEnvelope
} from "./transcript-observations.js";
import { readCompleteTranscriptRecords } from "./transcript-activity.js";

const componentCursorKey = (sessionId: string, componentId: string): string =>
  `${sessionId}\u0000${componentId}`;

export interface ClaudeTranscriptIndex {
  timestamps: Map<string, string>;
  userPositions: Map<string, { offset: number; line: number }>;
  envelopes: Map<string, ClaudeEnvelope>;
  hasUnterminatedTail: boolean;
  pendingMessageId: string | null;
  activationOffset: number;
  activationLine: number;
  activationTimestamp: string | null;
  lineCount: number;
}

const readPendingMessageId = async (
  transcriptPath: string,
  completeBoundary: number,
  sourceLength: number
): Promise<string | null> => {
  if (completeBoundary >= sourceLength) return null;
  const tail = await text(
    createReadStream(transcriptPath, {
      start: completeBoundary,
      end: sourceLength - 1
    })
  );
  try {
    const entry = JSON.parse(tail) as { uuid?: unknown } | null;
    return typeof entry?.uuid === "string" ? entry.uuid : null;
  } catch {
    return null;
  }
};

export const transcriptIndex = async (
  transcriptPath: string,
  activatedAt: string
): Promise<ClaudeTranscriptIndex> => {
  const timestamps = new Map<string, string>();
  const userPositions = new Map<string, { offset: number; line: number }>();
  const envelopes = new Map<string, ClaudeEnvelope>();
  const activation = Date.parse(activatedAt);
  let activationOffset = -1;
  let activationLine = -1;
  let byteOffset = 0;
  let lineNumber = 0;
  const sourceLength = (await stat(transcriptPath)).size;
  const completeBoundary = newlineTerminatedTranscriptBoundary(
    transcriptPath,
    sourceLength
  );
  const hasUnterminatedTail = completeBoundary < sourceLength;
  const pendingMessageId = await readPendingMessageId(
    transcriptPath,
    completeBoundary,
    sourceLength
  );
  if (completeBoundary === 0) {
    return {
      timestamps,
      userPositions,
      envelopes,
      hasUnterminatedTail,
      pendingMessageId,
      activationOffset: 0,
      activationLine: 0,
      activationTimestamp: null,
      lineCount: 0
    };
  }
  for await (const bytes of readCompleteTranscriptRecords(
    transcriptPath,
    completeBoundary
  )) {
    const line = bytes.toString("utf8");
    if (!line.trim()) {
      throw new Error("Claude transcript contains an empty complete record");
    }
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof entry.uuid === "string" &&
        typeof entry.timestamp === "string" &&
        Number.isFinite(Date.parse(entry.timestamp))
      ) {
        const timestamp = new Date(entry.timestamp).toISOString();
        timestamps.set(entry.uuid, timestamp);
        if (entry.type === "user")
          userPositions.set(entry.uuid, {
            offset: byteOffset,
            line: lineNumber
          });
        if (entry.toolUseResult || entry.isApiErrorMessage === true) {
          const detail = claudeEnvelope(entry);
          if (
            detail.apiError ||
            detail.interrupted ||
            detail.exitCode !== undefined
          )
            envelopes.set(entry.uuid, detail);
        }
        if (activationOffset < 0 && Date.parse(timestamp) >= activation) {
          activationOffset = byteOffset;
          activationLine = lineNumber;
        }
      }
    } catch {
      throw new Error("Claude transcript contains a malformed complete record");
    }
    byteOffset += bytes.length;
    lineNumber += 1;
  }
  if (byteOffset !== completeBoundary) {
    throw new Error("claude_transcript_short_read");
  }
  return {
    timestamps,
    userPositions,
    envelopes,
    hasUnterminatedTail,
    pendingMessageId,
    activationOffset: Math.max(0, activationOffset),
    activationLine: Math.max(0, activationLine),
    activationTimestamp:
      activationOffset < 0
        ? null
        : ([...timestamps.values()].find(
            (timestamp) => Date.parse(timestamp) >= activation
          ) ?? null),
    lineCount: lineNumber
  };
};

/** Only complete source records can establish a Conversation's activity. */
export const latestClaudeTranscriptActivity = async (
  transcriptPath: string,
  frontierOffset: number
): Promise<string | undefined> => {
  if (frontierOffset === 0) return undefined;
  let latest: string | undefined;
  for await (const bytes of readCompleteTranscriptRecords(
    transcriptPath,
    frontierOffset
  )) {
    let entry: unknown;
    try {
      entry = JSON.parse(bytes.toString("utf8"));
    } catch {
      // The importer reports malformed records. They cannot date a Conversation.
      continue;
    }
    const activity = claudeTranscriptRecordTimestamp(entry);
    if (activity && (!latest || activity > latest)) latest = activity;
  }
  return latest;
};

export const claudeHome = (env: NodeJS.ProcessEnv): string =>
  path.resolve(env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"));

export const claudeProjectsHome = (env: NodeJS.ProcessEnv): string =>
  path.join(claudeHome(env), "projects");

export const readClaudeTranscriptIdentity = async (
  transcriptPath: string,
  scanCompleteHistory = false
): Promise<{ sessionId: string; cwd: string } | null> => {
  const sessionId = path.basename(transcriptPath, ".jsonl");
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      sessionId
    )
  ) {
    return null;
  }
  const completeBoundary = newlineTerminatedTranscriptBoundary(transcriptPath);
  if (completeBoundary === 0) return null;
  // A resumed Claude Conversation can begin with a large prefix retained
  // from a different session. History can read beyond the live scan budget.
  const boundary = scanCompleteHistory
    ? completeBoundary
    : Math.min(completeBoundary, 1024 * 1024);
  let inspected = 0;
  for await (const bytes of readCompleteTranscriptRecords(
    transcriptPath,
    boundary
  )) {
    inspected += 1;
    if (!scanCompleteHistory && inspected > 2_000) break;
    try {
      const entry = JSON.parse(bytes.toString("utf8")) as Record<
        string,
        unknown
      > | null;
      if (
        entry?.sessionId === sessionId &&
        typeof entry.cwd === "string" &&
        entry.cwd.trim()
      ) {
        return { sessionId, cwd: entry.cwd };
      }
    } catch {
      if (!scanCompleteHistory) return null;
    }
  }
  return null;
};

export const discoverClaudeTranscriptSignals = async (
  state: ClaudeWatcherState,
  env: NodeJS.ProcessEnv = process.env
): Promise<ClaudeTranscriptWatcherSignal[]> => {
  const projectsHome = claudeProjectsHome(env);
  mkdirSync(projectsHome, { recursive: true, mode: 0o700 });
  const activation = Date.parse(state.activatedAt);
  const signals: ClaudeTranscriptWatcherSignal[] = [];
  const projects = (await readdir(projectsHome, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .slice(0, 1_000);
  for (const project of projects) {
    const projectPath = path.join(projectsHome, project.name);
    const files = (await readdir(projectPath, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isFile() &&
          !entry.isSymbolicLink() &&
          entry.name.endsWith(".jsonl")
      )
      .slice(0, 10_000);
    for (const file of files) {
      const transcriptPath = path.join(projectPath, file.name);
      const details = await stat(transcriptPath);
      const sourceSessionId = path.basename(file.name, ".jsonl");
      const cursor = state.cursors[componentCursorKey(sourceSessionId, "main")];
      if (cursor && details.mtimeMs <= Date.parse(cursor.updatedAt)) {
        continue;
      }
      if (details.mtimeMs < activation && !cursor) {
        continue;
      }
      const identity = await readClaudeTranscriptIdentity(transcriptPath);
      if (!identity) continue;
      signals.push({
        sourceSessionId: identity.sessionId,
        transcriptPath,
        cwd: identity.cwd,
        hookEventName: "FilesystemRecovery",
        observedAt: new Date(details.mtimeMs).toISOString()
      });
    }
  }
  return signals;
};

export const verifiedTranscriptPath = async (
  transcriptPath: string,
  sourceSessionId: string,
  env: NodeJS.ProcessEnv
): Promise<string> => {
  const [home, candidate] = await Promise.all([
    realpath(env.KOED_CLAUDE_SESSION_STORE_DIR ?? claudeHome(env)),
    realpath(path.resolve(transcriptPath))
  ]);
  if (candidate !== home && !candidate.startsWith(`${home}${path.sep}`)) {
    throw new Error("claude_transcript_outside_config_home");
  }
  if (path.basename(candidate) !== `${sourceSessionId}.jsonl`) {
    throw new Error("claude_transcript_session_identity_mismatch");
  }
  const file = await lstat(candidate);
  if (!file.isFile() || file.isSymbolicLink()) {
    throw new Error("claude_transcript_not_regular_file");
  }
  return candidate;
};

export const discoverClaudeHistoricalTranscriptSignals = async (
  sourceSessionIds: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<ClaudeTranscriptWatcherSignal[]> => {
  const requested = new Set(sourceSessionIds);
  if (requested.size === 0) {
    throw new Error("claude_historical_import_requires_session_selection");
  }
  const projectsHome = claudeProjectsHome(env);
  const signals: ClaudeTranscriptWatcherSignal[] = [];
  const projects = (
    await readdir(projectsHome, { withFileTypes: true })
  ).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink());
  for (const project of projects) {
    const projectPath = path.join(projectsHome, project.name);
    const files = (await readdir(projectPath, { withFileTypes: true })).filter(
      (entry) =>
        entry.isFile() &&
        !entry.isSymbolicLink() &&
        entry.name.endsWith(".jsonl") &&
        requested.has(path.basename(entry.name, ".jsonl"))
    );
    for (const file of files) {
      const transcriptPath = path.join(projectPath, file.name);
      const identity = await readClaudeTranscriptIdentity(transcriptPath, true);
      if (!identity || !requested.has(identity.sessionId)) continue;
      const details = await stat(transcriptPath);
      signals.push({
        sourceSessionId: identity.sessionId,
        transcriptPath,
        cwd: identity.cwd,
        hookEventName: "HistoricalImport",
        observedAt: details.mtime.toISOString()
      });
    }
  }
  const found = new Set(signals.map((signal) => signal.sourceSessionId));
  const missing = [...requested].filter((sessionId) => !found.has(sessionId));
  if (missing.length > 0) {
    throw new Error(
      `claude_historical_sessions_not_found:${missing.join(",")}`
    );
  }
  return signals;
};

export const discoverAllClaudeHistoricalTranscriptSignals = async (
  env: NodeJS.ProcessEnv = process.env
): Promise<ClaudeTranscriptWatcherSignal[]> => {
  const projectsHome = claudeProjectsHome(env);
  mkdirSync(projectsHome, { recursive: true, mode: 0o700 });
  const signals: ClaudeTranscriptWatcherSignal[] = [];
  const projects = (
    await readdir(projectsHome, { withFileTypes: true })
  ).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink());
  for (const project of projects) {
    const projectPath = path.join(projectsHome, project.name);
    const files = (await readdir(projectPath, { withFileTypes: true })).filter(
      (entry) =>
        entry.isFile() &&
        !entry.isSymbolicLink() &&
        entry.name.endsWith(".jsonl")
    );
    for (const file of files) {
      const transcriptPath = path.join(projectPath, file.name);
      const identity = await readClaudeTranscriptIdentity(transcriptPath, true);
      if (!identity) continue;
      const details = await stat(transcriptPath);
      signals.push({
        sourceSessionId: identity.sessionId,
        transcriptPath,
        cwd: identity.cwd,
        hookEventName: "HistoricalImport",
        observedAt: details.mtime.toISOString()
      });
    }
  }
  return signals;
};

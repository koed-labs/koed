import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ClaudeTranscriptWatcherSignal {
  sourceSessionId: string;
  transcriptPath: string;
  cwd: string;
  hookEventName?: string;
  turnBoundary?: boolean;
  boundaryOffset?: number;
  boundaryHook?: "Stop" | "StopFailure";
  observedAt?: string;
}

const koedHome = (env: NodeJS.ProcessEnv): string =>
  path.resolve(env.KOED_HOME ?? path.join(os.homedir(), ".koed"));

export const claudeWatcherSignalDirectory = (
  env: NodeJS.ProcessEnv = process.env
): string => path.join(koedHome(env), "run", "claude-transcript-signals");

export const claudeWatcherWakePath = (
  env: NodeJS.ProcessEnv = process.env
): string => path.join(koedHome(env), "run", "claude-transcript-watcher.wake");

const writePrivateFile = (target: string, content: string): void => {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, target);
};

export const signalClaudeTranscriptWatcher = (
  env: NodeJS.ProcessEnv,
  signal: ClaudeTranscriptWatcherSignal
): void => {
  const observedAt = signal.observedAt ?? new Date().toISOString();
  const identity = createHash("sha256")
    .update(`${signal.sourceSessionId}\0${path.resolve(signal.transcriptPath)}`)
    .digest("hex");
  // Completion signals are immutable until consumed. Ordinary wakes can
  // still coalesce without overwriting a Stop during the debounce interval.
  const boundaryHook =
    signal.hookEventName === "Stop" || signal.hookEventName === "StopFailure"
      ? signal.hookEventName
      : undefined;
  let boundaryOffset: number | undefined;
  if (boundaryHook) {
    try {
      const source = lstatSync(signal.transcriptPath);
      if (source.isFile() && source.size > 0) boundaryOffset = source.size;
    } catch {
      // The watcher can still match the wake by time after a delayed flush.
    }
  }
  const target = path.join(
    claudeWatcherSignalDirectory(env),
    boundaryHook
      ? `${identity}-${Date.now()}-${randomUUID()}.json`
      : `${identity}.json`
  );
  writePrivateFile(
    target,
    `${JSON.stringify({
      ...signal,
      observedAt,
      boundaryHook,
      boundaryOffset,
      turnBoundary: Boolean(boundaryHook) || signal.turnBoundary === true
    })}\n`
  );
  writePrivateFile(claudeWatcherWakePath(env), `${Date.now()}\n`);
};

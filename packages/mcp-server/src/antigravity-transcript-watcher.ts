import { lstat, rm } from "node:fs/promises";
import { watchKoedLocalWork } from "@koed-labs/shared";
import {
  listAntigravityCaptureSignals,
  readAntigravityCaptureSignal
} from "./antigravity-capture-signals.js";
import { isAntigravityMemoryWorkspace } from "./antigravity-memory-workspace.js";
import {
  listAntigravitySessionFolderMetadata,
  type AntigravitySessionFolderMetadata
} from "./antigravity-session-list.js";
import {
  captureAntigravityTranscript,
  type AntigravityCaptureConsent
} from "./antigravity-transcript-capture.js";
import { AntigravityOversizedRecordError } from "./antigravity-transcript-range.js";
import type { MemoryApiClient } from "./index.js";

const filesystemRecoveryMs = 3_000;
const sessionDiscoveryMs = 20_000;
const hookDiscoveryMs = 2_000;
const unassociatedSignalGraceMs = 120_000;
const sessionsPerPass = 16;

export const startAntigravityTranscriptWatcher = async ({
  client,
  executablePath,
  koedHome,
  env,
  home,
  surface = "cli",
  readConsent,
  historyAuthorized,
  onError
}: {
  client: MemoryApiClient;
  executablePath: string;
  koedHome: string;
  env: NodeJS.ProcessEnv;
  home: string;
  surface?: "app" | "cli";
  readConsent: () => AntigravityCaptureConsent | null;
  historyAuthorized?: () => boolean;
  onError: (code: string) => void;
}): Promise<{ scanNow(): Promise<void>; stop(): Promise<void> }> => {
  const controller = new AbortController();
  const consent = () => (controller.signal.aborted ? null : readConsent());
  let active: Promise<void> | undefined;
  let metadata: ReadonlyMap<string, AntigravitySessionFolderMetadata> =
    new Map();
  let lastDiscovery = 0;
  let lastSuccessfulDiscovery = 0;
  let nextObserved = 0;
  let wakeRequested = false;

  const reportCaptureError = (error: unknown) => {
    if (!consent()) return;
    const message = error instanceof Error ? error.message : "";
    onError(
      /^antigravity_[a-z_]+$/.test(message)
        ? message
        : "antigravity_capture_batch_failed"
    );
  };

  const pass = async () => {
    const current = consent();
    if (!current) return;
    const refresh = wakeRequested ? hookDiscoveryMs : sessionDiscoveryMs;
    if (surface === "cli" && Date.now() - lastDiscovery >= refresh) {
      lastDiscovery = Date.now();
      // Failed discovery invalidates stale Folder associations.
      metadata = new Map();
      lastSuccessfulDiscovery = 0;
      metadata = await listAntigravitySessionFolderMetadata({
        executablePath,
        cwd: koedHome,
        env: { ...env, HOME: home },
        signal: controller.signal
      });
      lastSuccessfulDiscovery = Date.now();
    }
    wakeRequested = false;
    const oldestByConversation = new Map<
      string,
      {
        file: string;
        observation: NonNullable<
          Awaited<ReturnType<typeof readAntigravityCaptureSignal>>
        >;
      }
    >();
    for (const file of await listAntigravityCaptureSignals(koedHome, surface)) {
      if (consent()?.revision !== current.revision) return;
      try {
        const observation = await readAntigravityCaptureSignal(file);
        if (
          !observation ||
          observation.revision !== current.revision ||
          (
            observation.workspacePaths ??
            (observation.cwd ? [observation.cwd] : [])
          ).some(isAntigravityMemoryWorkspace)
        ) {
          await rm(file, { force: true });
          continue;
        }
        if (surface === "cli") {
          const source = metadata.get(observation.sessionId);
          // Never let the hook establish a CLI Conversation's Folder.
          const mounted =
            observation.workspacePaths ??
            (observation.cwd ? [observation.cwd] : []);
          const additional = source?.additionalDirectories;
          if (
            !source ||
            (additional &&
              (mounted.length !== additional.length + 1 ||
                !additional.every((dir) => mounted.includes(dir))))
          ) {
            // Let a fresh listing catch up without permanently filling the queue.
            const queuedAt = (await lstat(file)).mtimeMs;
            if (lastSuccessfulDiscovery >= queuedAt + unassociatedSignalGraceMs)
              await rm(file, { force: true });
            continue;
          }
          if (source.cwd !== observation.cwd) {
            await rm(file, { force: true });
            continue;
          }
        }
        const oldest = oldestByConversation.get(observation.sessionId);
        if (
          !oldest ||
          observation.turn.endOffset < oldest.observation.turn.endOffset
        )
          oldestByConversation.set(observation.sessionId, {
            file,
            observation
          });
      } catch (error) {
        reportCaptureError(error);
      }
    }
    // Never let a later queued turn move the cursor past an earlier one.
    const queued = [...oldestByConversation.values()];
    for (
      let count = Math.min(queued.length, sessionsPerPass);
      count > 0;
      count--
    ) {
      if (consent()?.revision !== current.revision) return;
      const { file, observation } = queued[nextObserved % queued.length]!;
      nextObserved = (nextObserved + 1) % queued.length;
      try {
        if (
          !(await captureAntigravityTranscript({
            client,
            home,
            koedHome,
            cwd: observation.cwd,
            workspacePaths: observation.workspacePaths,
            externalSessionId: observation.sessionId,
            observedTurn: observation.turn,
            surface,
            readConsent: consent,
            historyAuthorized
          }))
        )
          await rm(file, { force: true });
      } catch (error) {
        if (error instanceof AntigravityOversizedRecordError)
          await rm(file, { force: true });
        reportCaptureError(error);
      }
    }
  };

  const scanNow = () => {
    if (controller.signal.aborted) return Promise.resolve();
    return (active ??= pass()
      .catch(() => {
        if (!controller.signal.aborted)
          onError("antigravity_session_discovery_failed");
      })
      .finally(() => {
        active = undefined;
      }));
  };
  const work = await watchKoedLocalWork(
    koedHome,
    surface === "app" ? "antigravity-app-transcript" : "antigravity-transcript",
    () => {
      wakeRequested = true;
      return scanNow();
    },
    () => onError("antigravity_capture_wake_failed")
  );
  const timer = setInterval(() => void scanNow(), filesystemRecoveryMs);
  timer.unref();
  void scanNow();
  return {
    scanNow,
    async stop() {
      controller.abort();
      clearInterval(timer);
      work.stop();
      await active;
    }
  };
};

import { rm } from "node:fs/promises";
import { watchKoedLocalWork } from "@koed-labs/shared";
import {
  listAntigravityAppCaptureSignals,
  readAntigravityAppCaptureSignal
} from "./antigravity-app-capture-signals.js";
import { isAntigravityMemoryWorkspace } from "./antigravity-memory-workspace.js";
import { listAntigravitySessionFolders } from "./antigravity-session-list.js";
import {
  captureAntigravityTranscript,
  type AntigravityCaptureConsent
} from "./antigravity-transcript-capture.js";
import type { MemoryApiClient } from "./index.js";

const filesystemRecoveryMs = 3_000;
const sessionDiscoveryMs = 20_000;
const hookDiscoveryMs = 2_000;
const sessionsPerPass = 16;

export const startAntigravityTranscriptWatcher = async ({
  client,
  executablePath,
  koedHome,
  env,
  home,
  surface = "cli",
  readConsent,
  onError
}: {
  client: MemoryApiClient;
  executablePath: string;
  koedHome: string;
  env: NodeJS.ProcessEnv;
  home: string;
  surface?: "app" | "cli";
  readConsent: () => AntigravityCaptureConsent | null;
  onError: (code: string) => void;
}): Promise<{ scanNow(): Promise<void>; stop(): Promise<void> }> => {
  const controller = new AbortController();
  const consent = () => (controller.signal.aborted ? null : readConsent());
  let active: Promise<void> | undefined;
  let metadata: ReadonlyMap<string, string> = new Map();
  let lastDiscovery = 0;
  let next = 0;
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
    if (surface === "app") {
      const files = await listAntigravityAppCaptureSignals(koedHome);
      const start = next;
      next =
        (next + Math.min(files.length, sessionsPerPass)) %
        Math.max(files.length, 1);
      for (let i = 0; i < Math.min(files.length, sessionsPerPass); i++) {
        if (consent()?.revision !== current.revision) return;
        const file = files[(start + i) % files.length]!;
        try {
          const observation = await readAntigravityAppCaptureSignal(file);
          if (
            !observation ||
            observation.revision !== current.revision ||
            isAntigravityMemoryWorkspace(observation.cwd) ||
            !(await captureAntigravityTranscript({
              client,
              home,
              cwd: observation.cwd,
              externalSessionId: observation.sessionId,
              sourceEndOffset: observation.sourceEndOffset,
              surface,
              readConsent: consent
            }))
          )
            await rm(file, { force: true });
        } catch (error) {
          reportCaptureError(error);
        }
      }
      return;
    }
    const refresh = wakeRequested ? hookDiscoveryMs : sessionDiscoveryMs;
    if (Date.now() - lastDiscovery >= refresh) {
      lastDiscovery = Date.now();
      // Failed discovery invalidates stale Folder associations.
      metadata = new Map();
      metadata = await listAntigravitySessionFolders({
        executablePath,
        cwd: koedHome,
        env: { ...env, HOME: home },
        signal: controller.signal
      });
    }
    wakeRequested = false;
    const entries = Array.from(metadata);
    for (
      let remaining = Math.min(entries.length, sessionsPerPass);
      remaining > 0;
      remaining--
    ) {
      if (consent()?.revision !== current.revision) return;
      const [externalSessionId, cwd] = entries[next % entries.length]!;
      next = (next + 1) % entries.length;
      if (isAntigravityMemoryWorkspace(cwd)) continue;
      try {
        await captureAntigravityTranscript({
          client,
          home,
          cwd,
          externalSessionId,
          readConsent: consent
        });
      } catch (error) {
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

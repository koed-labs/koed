import type { HistorySnapshot } from "@koed-labs/server";
import { memoryModelFixture } from "./renderer/v1/onboarding/memory-model.fixture.js";
import { homeStatus } from "./renderer/v1/home/home-status.fixture.js";
import { createAccelerationValidation } from "./acceleration-validation.js";
import {
  createProjectManagementValidationApi,
  validationIndependentProject,
  validationOwner
} from "./project-management-validation-api.js";
import type { AccelerationChoice } from "@koed-labs/server";
// Deterministic bridge used ONLY by the Vite validation entry, never the app entry.
import type { V1Profile } from "./ipc/v1-state-protocol.js";
import type {
  DesktopSetupSnapshot,
  DesktopSetupStageId,
  KoedServerStatus
} from "./types.js";
import {
  clients,
  stageIds,
  type ClientId
} from "./renderer/v1/onboarding/model.js";

export function installOnboardingValidation() {
  const query = new URLSearchParams(location.search);
  const fullApp = query.get("full") === "1";
  const scene = query.get("scene") ?? "ready";
  const outcome = query.get("outcome") ?? "partial";
  const listeners = new Set<(snapshot: DesktopSetupSnapshot) => void>();
  const acceleration = createAccelerationValidation(query, () =>
    fail("CUDA setup cancelled. You can retry or continue with CPU.")
  );
  let preference =
    (fullApp ? localStorage.getItem("onboarding-theme") : null) ??
    (query.get("theme") === "dark" ? "dark" : "light");
  let snapshot: DesktopSetupSnapshot = {
    activeStage: null,
    error: null,
    runId: "validation",
    sequence: 1,
    state: scene === "pending" || scene === "hardware" ? "ready" : "complete",
    stages: stageIds.map((id) => ({
      id,
      state:
        scene === "pending" || scene === "hardware" ? "pending" : "complete",
      message: "Ready",
      completedBytes: null,
      totalBytes: null
    }))
  };
  let resolveRun: ((snapshot: DesktopSetupSnapshot) => void) | undefined;
  let calls: { command: string; args?: Record<string, unknown> }[] = [];
  const status = {
    ...homeStatus(),
    generatedAt: new Date().toISOString(),
    api: { state: "healthy", url: "http://fixture.invalid" },
    lifecycle: { state: "running", message: "Running" },
    codex: { configured: false },
    claudeCode: { configured: false },
    pi: { configured: false },
    aiClients: Object.fromEntries(
      clients.map((c) => [
        c.id,
        {
          driverId: c.id,
          installed: { state: "healthy" },
          version:
            c.id === "codex"
              ? "0.163.0"
              : c.id === "claude"
                ? "2.1.267"
                : "1.1.0",
          profile: { state: "not_configured" },
          authentication: "unknown",
          capabilities: [],
          snapshotState: "current"
        }
      ])
    )
  } as unknown as KoedServerStatus;
  function publish() {
    snapshot = {
      ...snapshot,
      sequence: snapshot.sequence + 1,
      stages: snapshot.stages.map((s) => ({ ...s }))
    };
    for (const listener of listeners) listener(snapshot);
  }
  function stage(id: DesktopSetupStageId, fraction = 0) {
    const index = snapshot.stages.findIndex((stage) => stage.id === id);
    if (id === "acceleration")
      acceleration.progress(fraction ? "downloading" : "inference", fraction);
    snapshot = {
      ...snapshot,
      state: "running",
      activeStage: id,
      error: null,
      stages: snapshot.stages.map((s, i) => ({
        ...s,
        state: i < index ? "complete" : i === index ? "running" : "pending",
        completedBytes:
          i === index && fraction ? fraction * 512 * 1_048_576 : null,
        totalBytes: i === index && fraction ? 512 * 1_048_576 : null
      }))
    };
    publish();
  }
  function fail(
    message = "Memory models couldn’t finish setting up. Let’s try that step again."
  ) {
    acceleration.fail();
    snapshot = {
      ...snapshot,
      state: "failed",
      error: message,
      stages: snapshot.stages.map((s) =>
        s.id === snapshot.activeStage ? { ...s, state: "failed" } : s
      )
    };
    publish();
    resolveRun?.(snapshot);
    resolveRun = undefined;
  }
  function completeSetup() {
    acceleration.complete();
    snapshot = {
      ...snapshot,
      state: "complete",
      activeStage: null,
      error: null,
      stages: snapshot.stages.map((s) => ({ ...s, state: "complete" }))
    };
    publish();
    resolveRun?.(snapshot);
    resolveRun = undefined;
  }
  if (snapshot.state === "complete") acceleration.complete();
  if (scene === "running" || scene === "setup-error") {
    stage("model", 0.5);
    if (scene === "setup-error") fail();
  }
  const failed = new Set<string>();
  const existingProfile = fullApp && query.has("existingProfile");
  let profile: V1Profile = (fullApp &&
    JSON.parse(localStorage.getItem("onboarding-profile") ?? "null")) || {
    onboarding: {
      completed: existingProfile,
      selections: {},
      ...(existingProfile ? { homeTour: "dismissed" } : {})
    }
  };
  const fixture = {
    acceleration,
    calls: () => calls,
    stage,
    fail,
    completeSetup,
    setUnavailable: () => {
      status.lifecycle = { state: "stopped", message: "Stopped" };
    },
    setAuthentication: (
      id: ClientId,
      authentication: "authenticated" | "unknown" | "unauthenticated"
    ) => {
      status.aiClients![id]!.authentication = authentication;
    },
    complete: false,
    draft: undefined as unknown,
    savedAgent: undefined as unknown,
    ready: false,
    failCompletionWrites: 0,
    profile: () => profile
  };
  let historySnapshot: HistorySnapshot = {
    lookbackDays: null,
    enabled: true,
    readOnlyReason: null,
    runtimeState: "running",
    runtimeEpoch: "initial",
    revision: "a".repeat(64)
  };
  const history: import("./ipc/history-channel.js").DesktopHistoryBridge = {
    confirm: async () => {},
    inspect: async () => ({ snapshot: historySnapshot, operation: null }),
    apply: async ({ lookbackDays }) => {
      historySnapshot = {
        ...historySnapshot,
        lookbackDays,
        runtimeEpoch: "restarted",
        revision: "b".repeat(64)
      };
      return {
        snapshot: historySnapshot,
        operation: {
          id: "saved",
          state: "complete",
          message: "History settings applied."
        }
      };
    }
  };
  Object.assign(window, { onboardingValidation: fixture });
  Object.defineProperty(window, "koedDesktop", {
    configurable: true,
    value: {
      history,
      acceleration: acceleration.api,
      ...(fullApp && {
        personalMemory: createProjectManagementValidationApi().api
      }),
      localAiClients: memoryModelFixture(() =>
        clients
          .filter(
            (c) => status.aiClients?.[c.id]?.authentication === "authenticated"
          )
          .map((c) => c.id)
      ),
      v1State: {
        readProfile: async () => structuredClone(profile),
        writeProfile: async (next: V1Profile) => {
          if (
            (next.onboarding.homeTour === "pending" ||
              next.onboarding.homeTour === "pending-replay") &&
            fixture.failCompletionWrites > 0
          ) {
            fixture.failCompletionWrites--;
            throw new Error("Profile save failed. Try again.");
          }
          profile = structuredClone(next);
          localStorage.setItem("onboarding-profile", JSON.stringify(profile));
          return structuredClone(profile);
        },
        readIdentity: async () => ({
          ownerId: validationOwner,
          scopeKey: "validation-personal"
        }),
        readProvenance: async () => ({
          schemaVersion: 1,
          conversations: {},
          projects: {}
        })
      },
      setup: {
        inspect: async () => snapshot,
        subscribe: (listener: (s: DesktopSetupSnapshot) => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        run: (choice?: AccelerationChoice) => {
          if (choice?.confirmMlxSwitch && query.get("check") === "metal")
            return Promise.reject(
              new Error(
                "Koed couldn’t run MLX on this Mac. You’re still using GGUF."
              )
            );
          acceleration.run(choice);
          calls.push({
            command: "setup_run",
            ...(choice ? { args: { acceleration: choice } } : {})
          });
          const ids = choice?.installCuda
            ? [
                ...stageIds.slice(0, 3),
                "acceleration" as const,
                ...stageIds.slice(3)
              ]
            : stageIds;
          snapshot.stages = ids.map(
            (id) =>
              snapshot.stages.find((stage) => stage.id === id) ?? {
                id,
                state: "pending",
                message: "Pending",
                completedBytes: null,
                totalBytes: null
              }
          );
          stage("package");
          return new Promise<DesktopSetupSnapshot>((resolve) => {
            resolveRun = resolve;
            if (query.get("device") === "mlx" && scene === "hardware") {
              const steps =
                query.get("scenario") === "existing" &&
                !choice?.confirmMlxSwitch
                  ? (["services", "verification"] as const)
                  : stageIds.slice(1);
              steps.forEach((id, i) =>
                window.setTimeout(() => stage(id), (i + 1) * 540)
              );
              window.setTimeout(completeSetup, (steps.length + 1) * 540);
            }
          });
        }
      },
      theme: {
        get: async () => preference,
        set: async (value: string) => {
          preference = value;
          localStorage.setItem("onboarding-theme", value);
          return { preference, resolvedDark: value === "dark" };
        }
      },
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls = [...calls, { command, args }];
        if (command === "status") return structuredClone(status);
        if (fullApp && command === "ensure_independent_project")
          return { project: validationIndependentProject };
        const id = command.split("_")[1] as ClientId;
        if (!clients.some((c) => c.id === id))
          throw new Error(`Unexpected validation command ${command}`);
        if (
          outcome === "failure" ||
          ((outcome === "partial" ||
            outcome === "details" ||
            outcome === "long-details") &&
            id === "claude" &&
            !failed.has(id))
        ) {
          failed.add(id);
          return {
            ok: false,
            message:
              outcome === "details" || outcome === "long-details"
                ? "Could not update the Claude Code profile: the settings file is not writable. Check its permissions and try again. ".repeat(
                    outcome === "long-details" ? 40 : 1
                  )
                : "Couldn’t connect. Try again."
          };
        }
        if (id === "antigravity") {
          status.antigravity = {
            state: "healthy",
            detected: true,
            configured: true,
            details: { captureConnected: true, historyAuthorized: true }
          };
        }
        Object.assign(status.aiClients![id]!, {
          profile: { state: "healthy" },
          authentication: "authenticated"
        });
        return { ok: true };
      }
    }
  });
  return { fixture, scene };
}

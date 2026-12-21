import { randomUUID } from "node:crypto";
import type { createOperationReceipt } from "./operation-receipt.js";
import { DesktopSupervisorRequestInterruptedError } from "./private-supervisor.js";
import type {
  AccelerationChoice,
  SwitchConsent,
  SwitchTarget,
  SwitchPreview,
  AccelerationOperation,
  AccelerationSnapshot,
  AccelerationInstallProgress,
  AccelerationInstallResult,
  DesktopAccelerationApi,
  DesktopAccelerationState
} from "@koed-labs/server";

type Lifecycle = {
  state: "stopped" | "starting" | "running" | "unavailable";
  epoch: string;
};
export interface AccelerationControllerDependencies {
  receipt?: ReturnType<typeof createOperationReceipt>;
  inspect: (refresh: boolean) => Promise<AccelerationSnapshot>;
  save: (
    choice: Pick<AccelerationChoice, "preference" | "expectedRevision">
  ) => Promise<AccelerationSnapshot>;
  previewSwitch?: (target: SwitchTarget) => Promise<SwitchPreview>;
  switchEmbedding?: (
    consent: SwitchConsent,
    ...args: Parameters<AccelerationControllerDependencies["install"]>
  ) => Promise<AccelerationInstallResult>;
  switchMlx?: (
    plan: string,
    ...args: Parameters<AccelerationControllerDependencies["install"]>
  ) => Promise<AccelerationInstallResult>;
  switchCpu?: AccelerationControllerDependencies["install"];
  install: (
    expectedRevision: string,
    signal: AbortSignal,
    progress: (event: AccelerationInstallProgress) => void
  ) => Promise<AccelerationInstallResult>;
  exclusive: <T>(action: () => Promise<T>) => Promise<T>;
  observe: () => Lifecycle;
  explicitStopGeneration: () => number;
  stop: () => Promise<void>;
  start: () => Promise<void>;
  assertAvailable: (origin: "settings" | "setup") => void;
}

// One operation belongs to the main process, not a renderer or its subscription.
// Lifecycle serialization encloses inspection, confirmed stop, mutation and start.
export function createAccelerationController(
  deps: AccelerationControllerDependencies
): DesktopAccelerationApi & {
  isRunning: () => boolean;
  supersede: () => void;
  subscribe: (
    listener: (state: DesktopAccelerationState) => void
  ) => () => void;
  wait: () => Promise<DesktopAccelerationState>;
  applyForSetup: (
    choice: AccelerationChoice
  ) => Promise<DesktopAccelerationState>;
} {
  let snapshot: AccelerationSnapshot | null = null;
  const previous = deps.receipt?.previous;
  // Finished receipts are history, not a new failure in this main process.
  // Only unfinished work needs reconciliation after an application restart.
  let operation: AccelerationOperation | null =
    previous &&
    (previous.state === "running" || previous.state === "interrupted")
      ? {
          ...previous,
          sequence: previous.sequence + 1,
          state: "interrupted",
          phase: "checking",
          cancellable: false,
          completedBytes: null,
          totalBytes: null,
          message: "The change was interrupted; check settings before retrying."
        }
      : null;
  let controller: AbortController | null = null;
  let reviewing = false;
  let runningReview:
    | (SwitchConsent & {
        reviewKey: string;
        revision: string;
        generation: number;
        epoch: string;
      })
    | undefined;
  let active: Promise<void> | null = null;
  let choiceInFlight: string | null = null;
  const listeners = new Set<(state: DesktopAccelerationState) => void>();
  const state = (): DesktopAccelerationState => ({
    snapshot,
    operation: operation ? { ...operation } : null
  });
  const publish = (update: Partial<AccelerationOperation>) => {
    if (operation) {
      operation = { ...operation, ...update, sequence: operation.sequence + 1 };
      if (operation.state !== "running") {
        try {
          deps.receipt?.save({
            id: operation.id,
            sequence: operation.sequence,
            state: operation.state
          });
        } catch {
          /* The initial running receipt still records interrupted work. */
        }
      }
      for (const listener of listeners) {
        try {
          listener(state());
        } catch {
          /* Observation cannot fail an operation. */
        }
      }
    }
  };
  const refresh = async (force: boolean) => {
    snapshot = await deps.inspect(force);
    return snapshot;
  };

  // Only a deliberate review may briefly stop a live installation. Never keep it
  // stopped while waiting for a decision in the renderer.
  async function previewSwitch(
    target: SwitchTarget,
    revision: string,
    epoch: string
  ): Promise<SwitchPreview> {
    if (active || reviewing || !deps.previewSwitch)
      throw new Error("Wait for the current operation to finish.");
    const preview = deps.previewSwitch;
    runningReview = undefined;
    const generation = deps.explicitStopGeneration();
    const current = () => generation === deps.explicitStopGeneration();
    reviewing = true;
    try {
      return await deps.exclusive(async () => {
        deps.assertAvailable("settings");
        const before = await refresh(true);
        const live = deps.observe();
        if (
          !current() ||
          before.readOnlyReason ||
          before.revision !== revision ||
          !before.switchTargets?.includes(target) ||
          live.epoch !== epoch ||
          live.epoch !== before.runtimeEpoch ||
          (live.state !== "stopped" && live.state !== "running")
        )
          throw new Error(
            "Processing changed. Check your device and try again."
          );
        const restart = live.state === "running";
        if (restart) await deps.stop();
        let plan: SwitchPreview;
        try {
          if (!current() || deps.observe().state !== "stopped")
            throw new Error("Koed could not pause local services for review.");
          plan = await preview(target);
          if (!current() || plan.destination !== target)
            throw new Error("Review interrupted. Check your device again.");
        } finally {
          if (restart && current() && deps.observe().state === "stopped")
            await deps.start();
        }
        if (restart && current() && plan.allowed && plan.reviewKey) {
          runningReview = {
            target,
            planId: plan.planId,
            reviewKey: plan.reviewKey,
            revision,
            generation,
            epoch: deps.observe().epoch
          };
        }
        return plan;
      });
    } finally {
      reviewing = false;
    }
  }

  async function execute(
    choice: AccelerationChoice,
    operationId: string,
    abort: AbortController,
    stopGeneration: number,
    origin: "settings" | "setup"
  ) {
    let stopped = false;
    let saved = false;
    let runningBefore = false;
    const stillAuthorized = () =>
      deps.explicitStopGeneration() === stopGeneration;
    const check = () => {
      abort.signal.throwIfAborted();
      if (!stillAuthorized())
        throw new Error(
          "A newer stop request superseded this change. Koed remains stopped."
        );
    };
    await deps.exclusive(async () => {
      try {
        deps.assertAvailable(origin);
        check();
        const before = await refresh(true);
        check();
        if (before.readOnlyReason) throw new Error(before.readOnlyReason);
        if (before.revision !== choice.expectedRevision)
          throw new Error(
            "Processing configuration changed. Check again before applying your choice."
          );
        if (
          choice.installCuda &&
          (choice.preference !== "auto" || before.hardware.backend !== "cuda")
        )
          throw new Error(
            "CUDA installation requires an explicit CUDA processing choice."
          );
        const live = deps.observe();
        if (live.epoch !== before.runtimeEpoch)
          throw new Error(
            "The running Koed instance changed. Check again before changing processing."
          );
        if (live.state !== "running" && live.state !== "stopped")
          throw new Error(
            "Wait for Koed's current lifecycle operation to finish, then check again."
          );
        runningBefore = live.state === "running";
        const plan = choice.confirmMlxSwitch;
        let consent = choice.confirmEmbeddingSwitch;
        const reviewed = runningReview;
        runningReview = undefined;
        if (
          consent &&
          (plan ||
            choice.installCuda ||
            choice.confirmCpuSwitch ||
            !before.switchTargets?.includes(consent.target) ||
            !deps.switchEmbedding ||
            choice.preference !==
              (consent.target === "gguf-cpu" ? "cpu" : "auto"))
        )
          throw new Error("Review the runtime change again before switching.");
        if (
          plan &&
          (origin !== "setup" ||
            runningBefore ||
            choice.preference !== "auto" ||
            choice.installCuda ||
            choice.confirmCpuSwitch ||
            !before.mlxTransition?.allowed ||
            before.mlxTransition.planId !== plan ||
            !deps.switchMlx)
        )
          throw new Error(
            "The MLX switch needs a new review. Your existing setup has been kept."
          );
        if (
          !plan &&
          !consent &&
          choice.preference === before.preference &&
          !choice.installCuda
        ) {
          publish({
            state: "complete",
            phase: "ready",
            cancellable: false,
            message: "The processing preference is already saved."
          });
          return;
        }
        const switchCpu =
          !consent &&
          choice.preference === "cpu" &&
          before.model.runtimeKind === "swift-mlx";
        if (
          switchCpu &&
          (!before.cpuTransition?.allowed ||
            !choice.confirmCpuSwitch ||
            !deps.switchCpu)
        )
          throw new Error(
            "CPU needs llama-server, GGUF and a compatible index. Swift MLX remains active."
          );
        if (choice.preference === "auto") {
          if (before.hardware.state !== "available")
            throw new Error(before.hardware.reason);
          if (
            before.hardware.backend === "cuda" &&
            !choice.installCuda &&
            !["installed", "outdated"].includes(before.cuda.state)
          )
            throw new Error(
              "Install a compatible CUDA add-on before enabling GPU processing."
            );
        }
        if (runningBefore) {
          publish({ phase: "stopping", message: "Stopping local services…" });
          // The manager's internal stop does not count as a new explicit User stop.
          await deps.stop();
          stopped = true;
        }
        check();
        if (deps.observe().state !== "stopped")
          throw new Error(
            "Koed did not stop. The processing preference was not changed."
          );
        let expectedRevision = choice.expectedRevision;
        // Services restarted after review and may have indexed more memories.
        // Re-audit under the confirmed stop. Never refresh a CLI, setup or
        // unrelated plan, or carry consent across a change in switch terms.
        if (
          consent &&
          reviewed &&
          origin === "settings" &&
          runningBefore &&
          reviewed.planId === consent.planId &&
          reviewed.target === consent.target &&
          reviewed.revision === expectedRevision &&
          reviewed.epoch === live.epoch &&
          reviewed.generation === stopGeneration &&
          deps.previewSwitch
        ) {
          publish({
            phase: "checking",
            message: "Checking your latest memories…"
          });
          const latest = await deps.previewSwitch(consent.target);
          check();
          if (!latest.allowed) throw new Error(latest.reason);
          if (
            latest.destination !== consent.target ||
            latest.reviewKey !== reviewed.reviewKey
          )
            throw new Error("Your setup changed. Check compatibility again.");
          consent = { target: consent.target, planId: latest.planId };
        }
        if (choice.installCuda || switchCpu || plan || consent) {
          const install = consent
            ? deps.switchEmbedding!.bind(undefined, consent)
            : plan
              ? deps.switchMlx!.bind(undefined, plan)
              : switchCpu
                ? deps.switchCpu!
                : deps.install;
          const installed = await install(
            expectedRevision,
            abort.signal,
            (progress) => {
              if (
                operation?.id !== operationId ||
                operation.state !== "running"
              )
                return;
              if (!stillAuthorized()) abort.abort();
              publish({
                ...progress,
                cancellable: progress.phase !== "activating"
              });
            }
          );
          snapshot = installed.snapshot;
          if (consent) {
            if (
              installed.validation !== "inference" ||
              snapshot.preference !== choice.preference ||
              snapshot.model.runtimeKind !==
                (consent.target === "mlx-metal" ? "swift-mlx" : "llama-server")
            )
              throw new Error(
                "Could not verify the selected runtime. Check service status."
              );
            saved = true;
          } else if (plan) {
            if (
              installed.validation !== "inference" ||
              snapshot.model.runtimeKind !== "swift-mlx" ||
              snapshot.preference !== "auto"
            )
              throw new Error(
                "Could not verify the MLX selection. Check your setup again."
              );
            saved = true;
          } else if (switchCpu) {
            if (
              snapshot.model.runtimeKind === "swift-mlx" ||
              snapshot.preference !== "cpu"
            )
              throw new Error("Could not verify the CPU configuration.");
            saved = true;
          } else if (installed.validation !== "inference")
            throw new Error(
              "CUDA device discovery is incomplete without verified model inference. Continue with CPU or retry verification."
            );
          expectedRevision = installed.snapshot.revision;
          check();
        }
        publish({
          phase: "saving",
          cancellable: false,
          message: "Saving the processing preference…"
        });
        if (!saved)
          snapshot = await deps.save({
            preference: choice.preference,
            expectedRevision
          });
        saved = true;
        if (runningBefore && stillAuthorized()) {
          publish({
            phase: "starting",
            message: "Starting local services and checking the active backend…"
          });
          await deps.start();
        }
        const after = await refresh(true);
        if (
          consent &&
          runningBefore &&
          stillAuthorized() &&
          (after.embedding.state !== "ready" ||
            after.embedding.runtimeKind !== after.model.runtimeKind ||
            after.embedding.backend !==
              (consent.target === "gguf-cpu" ? "cpu" : "metal"))
        )
          throw new Error(
            "The runtime was saved, but its active backend could not be verified. Check service status."
          );
        publish({
          state: "complete",
          phase: "ready",
          cancellable: false,
          message: !stillAuthorized()
            ? "Preference saved. Koed remains stopped after your newer stop request."
            : !runningBefore
              ? "Preference saved. Koed will use it the next time services start."
              : snapshot?.embedding.state !== "ready"
                ? "Preference saved. The active embedding backend could not be verified. Check service status."
                : choice.preference === "auto" &&
                    snapshot.embedding.backend === "cpu"
                  ? "Koed is ready using CPU fallback."
                  : `Koed is ready using ${snapshot.embedding.backend?.toUpperCase()}.`
        });
      } catch (error) {
        let recovery = "";
        const interrupted =
          error instanceof DesktopSupervisorRequestInterruptedError ||
          (abort.signal.aborted &&
            !saved &&
            ["activating", "saving", "starting"].includes(
              operation?.phase ?? ""
            ));
        // Restore a prior running state only before a successful preference save.
        // A later explicit stop always wins. There is no pointer/config rollback.
        if (
          stopped &&
          !interrupted &&
          runningBefore &&
          !saved &&
          stillAuthorized() &&
          deps.observe().state === "stopped"
        ) {
          try {
            await deps.start();
          } catch {
            recovery =
              " Previous services could not restart; check service status.";
          }
        }
        await refresh(true).catch(() => {
          snapshot = null;
        });
        publish({
          state: interrupted
            ? "interrupted"
            : abort.signal.aborted && !saved
              ? "cancelled"
              : "failed",
          cancellable: false,
          message: interrupted
            ? "The processing change was interrupted. Review the current runtime and preference before retrying or choosing CPU."
            : `${abort.signal.aborted && !saved ? "Processing change cancelled." : error instanceof Error ? error.message : "Processing change failed."}${recovery}`
        });
      }
    });
  }

  const apply = async (
    choice: AccelerationChoice,
    origin: "settings" | "setup"
  ) => {
    if (reviewing) throw new Error("Wait for the runtime review to finish.");
    if (active) {
      if (choiceInFlight === JSON.stringify(choice)) return state();
      throw new Error(
        "A processing change is already running. Wait for it to finish or cancel it first."
      );
    }
    deps.assertAvailable(origin);
    const abort = new AbortController();
    controller = abort;
    choiceInFlight = JSON.stringify(choice);
    operation = {
      id: randomUUID(),
      sequence: 1,
      state: "running",
      phase: "checking",
      cancellable: true,
      completedBytes: null,
      totalBytes: null,
      message: "Checking configuration and runtime ownership…"
    };
    // Record before entering the lifecycle queue or performing a mutation.
    try {
      deps.receipt?.save({
        id: operation.id,
        sequence: operation.sequence,
        state: "running"
      });
    } catch {
      controller = null;
      choiceInFlight = null;
      operation = {
        ...operation,
        state: "failed",
        cancellable: false,
        message:
          "The processing operation could not be recorded. Check local disk access before retrying."
      };
      throw new Error(operation.message);
    }
    const stopGeneration = deps.explicitStopGeneration();
    active = execute(choice, operation.id, abort, stopGeneration, origin)
      .catch((error: unknown) => {
        publish({
          state: "failed",
          cancellable: false,
          message:
            error instanceof Error ? error.message : "Processing change failed."
        });
      })
      .finally(() => {
        active = null;
        controller = null;
        choiceInFlight = null;
      });
    return state();
  };
  return {
    async inspect(force = false) {
      if (!active) await deps.exclusive(() => refresh(force));
      return state();
    },
    previewSwitch,
    apply: (choice) => apply(choice, "settings"),
    applyForSetup: (choice) => apply(choice, "setup"),
    supersede: () => controller?.abort(),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async cancel(id) {
      if (
        operation?.id === id &&
        operation.state === "running" &&
        operation.cancellable
      )
        controller?.abort();
      return state();
    },
    isRunning: () => reviewing || active !== null,
    async wait() {
      await active;
      return state();
    }
  };
}

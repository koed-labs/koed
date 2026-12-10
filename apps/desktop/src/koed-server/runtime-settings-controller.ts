import { randomUUID } from "node:crypto";
import {
  isSettingsChoiceRejection,
  type RuntimeSettingsSnapshot,
  type DesktopSettingsState
} from "@koed-labs/server";
import type { createOperationReceipt } from "./operation-receipt.js";

// Main owns the operation, including when Settings closes or its renderer reloads.
export function createRuntimeSettingsController<
  S extends RuntimeSettingsSnapshot,
  C extends { expectedRevision: string; expectedRuntimeEpoch?: string }
>(
  section: "Performance" | "History",
  deps: {
    inspect: () => Promise<S>;
    save: (choice: C) => Promise<S>;
    exclusive: <T>(action: () => Promise<T>) => Promise<T>;
    observe: () => { state: string; epoch: string };
    explicitStopGeneration: () => number;
    assertAvailable: () => void;
    stop: () => Promise<void>;
    start: () => Promise<void>;
    receipt?: ReturnType<typeof createOperationReceipt>;
  }
) {
  const name = section.toLowerCase();
  let snapshot: S | null = null;
  const previous = deps.receipt?.previous;
  let sequence = previous?.sequence ?? 0;
  let operation: DesktopSettingsState<S>["operation"] =
    previous?.state === "running" || previous?.state === "interrupted"
      ? {
          id: previous.id,
          state: "interrupted",
          message: `The previous ${name} change was interrupted. Check the saved settings and service status before trying again.`
        }
      : null;
  let pending: Promise<void> | null = null;
  const state = (): DesktopSettingsState<S> => ({
    snapshot,
    operation: operation && { ...operation }
  });
  const running = () => operation?.state === "running";
  const update = (
    message: string,
    status: NonNullable<typeof operation>["state"] = "running"
  ) => {
    operation = { id: operation!.id, state: status, message };
    if (status !== "running") {
      try {
        deps.receipt?.save({ id: operation.id, sequence, state: status });
      } catch {
        /* The initial receipt still records interrupted work. */
      }
    }
  };
  return {
    isRunning: running,
    wait: async () => {
      await pending;
      return state();
    },
    inspect: async () => {
      if (!running())
        await deps.exclusive(async () => {
          snapshot = await deps.inspect();
        });
      return state();
    },
    apply: async (choice: C) => {
      if (running()) throw new Error(`A ${name} change is already running.`);
      deps.assertAvailable();
      const observed = deps.observe();
      const stopGeneration = deps.explicitStopGeneration();
      const authorized = () => stopGeneration === deps.explicitStopGeneration();
      const assertAuthorized = () => {
        if (!authorized())
          throw new Error(
            `${section} change interrupted by a stop request. Services were left stopped.`
          );
      };
      operation = {
        id: randomUUID(),
        state: "running",
        message: `Checking ${name} settings…`
      };
      sequence += 1;
      try {
        deps.receipt?.save({ id: operation.id, sequence, state: "running" });
      } catch (error) {
        operation = null;
        throw error;
      }
      pending = deps
        .exclusive(async () => {
          let stopped = false;
          let attemptedSave = false;
          let saved = false;
          try {
            deps.assertAvailable();
            assertAuthorized();
            snapshot = await deps.inspect();
            if (snapshot.readOnlyReason)
              throw new Error(snapshot.readOnlyReason);
            if (snapshot.revision !== choice.expectedRevision)
              throw new Error(
                `${section} settings changed. Discard your draft and try again.`
              );
            if (
              (choice.expectedRuntimeEpoch !== undefined &&
                choice.expectedRuntimeEpoch !== observed.epoch) ||
              snapshot.runtimeEpoch !== observed.epoch ||
              !["running", "stopped"].includes(snapshot.runtimeState)
            )
              throw new Error(
                `Service status changed. Check again before applying ${name} settings.`
              );
            if (observed.state === "running") {
              update("Stopping local services…");
              await deps.stop();
              stopped = true;
              if (deps.observe().state !== "stopped")
                throw new Error(
                  `Local services did not stop. ${section} settings were not saved.`
                );
            }
            assertAuthorized();
            update(`Saving ${name} settings…`);
            attemptedSave = true;
            snapshot = await deps.save(choice);
            saved = true;
            assertAuthorized();
            if (stopped) {
              update("Restarting local services…");
              await deps.start();
              assertAuthorized();
            }
            snapshot = await deps.inspect();
            update(
              stopped
                ? `${section} settings applied.`
                : `${section} settings saved. They will apply when local services start.`,
              "complete"
            );
          } catch (error) {
            // If saving was attempted, its result could be ambiguous after a
            // disconnect. Do not silently start a possibly changed configuration.
            // A rejected choice wrote nothing, so restarting is safe.
            if (
              stopped &&
              !saved &&
              (!attemptedSave || isSettingsChoiceRejection(error)) &&
              authorized() &&
              deps.observe().state === "stopped"
            ) {
              try {
                await deps.start();
              } catch {
                /* Report the original failure. */
              }
            }
            try {
              snapshot = await deps.inspect();
            } catch {
              snapshot = null;
            }
            const message =
              error instanceof Error
                ? error.message
                : `${section} settings could not be applied.`;
            // Restart failures already say the settings were saved.
            const savedPrefix =
              saved && !message.startsWith(`${section} settings were saved`)
                ? `${section} settings were saved. `
                : "";
            update(
              `${savedPrefix}${message}`,
              authorized() ? "failed" : "interrupted"
            );
          }
        })
        .catch((error: unknown) => {
          // Includes queue or receipt failures. Never leave the renderer polling forever.
          operation = {
            id: operation!.id,
            state: "failed",
            message:
              error instanceof Error
                ? error.message
                : `${section} change failed.`
          };
        })
        .finally(() => {
          pending = null;
        });
      return state();
    }
  };
}

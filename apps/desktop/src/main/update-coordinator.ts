import type { DesktopUpdateState } from "@koed-labs/shared/desktop-update-contract";
import type { DesktopUpdateDiscovery } from "./update-discovery.js";
import {
  MacUpdatePendingError,
  MacUpdateStagedError,
  type MacUpdateAsset
} from "./mac-update-transport.js";
import {
  restoreFailureMessage,
  UpdatePreparationError
} from "../koed-server/update-preparation.js";

type Transfer = NonNullable<DesktopUpdateState["transfer"]>;
type Transport = {
  download(
    asset: MacUpdateAsset,
    progress: (percent: number) => void,
    signal: AbortSignal
  ): Promise<void>;
  install(
    asset: MacUpdateAsset,
    signal: AbortSignal,
    onArmed: () => void
  ): Promise<void>;
  dispose(): Promise<void>;
};

// Discovery never stages an update. Keep the selected ZIP and its capabilities
// in main; IPC only expresses the two separate user decisions.
export function createUpdateCoordinator(options: {
  discovery: DesktopUpdateDiscovery;
  transport: Transport;
  prepare: (version: string) => Promise<void>;
  release: (staged?: boolean) => Promise<void> | void;
  preparationMessage: (error: unknown) => string;
}) {
  const { discovery, transport } = options;
  const listeners = new Set<(value: DesktopUpdateState) => void>();
  let selected: {
    asset: MacUpdateAsset;
    state: DesktopUpdateState;
    transfer: Transfer;
    controller: AbortController;
    armed: boolean;
  } | null = null;
  let disposed = false;
  const current = (): DesktopUpdateState =>
    selected
      ? { ...selected.state, transfer: { ...selected.transfer } }
      : discovery.current();
  const publish = () => {
    if (!disposed)
      for (const listener of listeners) {
        try {
          listener(current());
        } catch {
          console.warn("Could not send Desktop update status.");
        }
      }
  };
  const unsub = discovery.subscribe((state) => {
    if (
      selected &&
      !selected.armed &&
      selected.transfer.phase !== "restart_required" &&
      ["current", "available"].includes(state.status)
    ) {
      const next = discovery.asset();
      if (
        !next ||
        next.version !== selected.asset.version ||
        next.sha256 !== selected.asset.sha256 ||
        next.size !== selected.asset.size
      ) {
        selected.controller.abort();
        // Keep the install slot until preparation and rollback have settled.
        if (selected.transfer.phase !== "installing") selected = null;
      }
    }
    publish();
  });
  const download = () => {
    if (disposed || (selected && selected.transfer.phase !== "failed")) return;
    // A temporary discovery outage does not invalidate a pinned, immutable
    // release. A positive discovery of a replacement above does.
    const state = selected?.state ?? discovery.current();
    const asset = selected?.asset ?? discovery.asset();
    if (
      !asset ||
      state.status !== "available" ||
      !state.release?.inApp ||
      state.release.version !== asset.version
    )
      return;
    const controller = new AbortController();
    selected = {
      controller,
      armed: false,
      asset,
      state,
      transfer: { phase: "downloading", percent: 0 }
    };
    publish();
    void (async () => {
      try {
        await transport.download(
          asset,
          (percent) => {
            if (
              selected?.controller !== controller ||
              !Number.isFinite(percent)
            )
              return;
            const next = Math.max(0, Math.min(99, Math.floor(percent)));
            if (next <= selected.transfer.percent) return;
            selected.transfer = { phase: "downloading", percent: next };
            publish();
          },
          controller.signal
        );
        if (selected?.controller !== controller) return;
        selected.transfer = { phase: "ready", percent: 100 };
      } catch {
        if (selected?.controller !== controller) return;
        selected.transfer = {
          phase: "failed",
          percent: 0,
          message:
            "Koed could not download and verify the update. Retry or use the manual installer."
        };
      }
      publish();
    })();
  };
  const install = () => {
    const target = selected;
    if (
      disposed ||
      !target ||
      !["ready", "blocked"].includes(target.transfer.phase)
    )
      return;
    target.transfer = { phase: "installing", percent: 100 };
    publish();
    void (async () => {
      let prepared = false;
      let slow: ReturnType<typeof setTimeout> | undefined;
      try {
        await options.prepare(target.asset.version);
        prepared = true;
        target.controller.signal.throwIfAborted();
        slow = setTimeout(() => {
          if (target !== selected || target.transfer.phase !== "installing")
            return;
          // There is no API to prove that interrupted staging cannot still install.
          target.transfer.message =
            "Look for a macOS update prompt. Leave Koed open until macOS finishes preparing the update.";
          publish();
        }, 90_000);
        slow.unref();
        await transport.install(target.asset, target.controller.signal, () => {
          target.armed = true;
        });
        // Native updater owns the exit/relaunch now. Keep the fence until exit.
      } catch (error) {
        if (selected !== target) return;
        const staged = error instanceof MacUpdateStagedError;
        const pending = error instanceof MacUpdatePendingError;
        // Preparation may already have released the reservation before restore failed.
        let restored = !(
          error instanceof UpdatePreparationError && error.reason === "restore"
        );
        try {
          await options.release(staged || pending);
        } catch (releaseError) {
          restored = false;
          console.warn(
            "Could not restore local services after update preparation.",
            releaseError
          );
        }
        if (selected !== target) return;
        const superseded =
          target.controller.signal.aborted && !staged && !pending;
        if (superseded && restored) {
          selected = null;
          publish();
          return;
        }
        target.transfer = !restored
          ? {
              phase: superseded ? "restart_required" : "blocked",
              percent: 100,
              message: restoreFailureMessage
            }
          : staged || pending
            ? {
                phase: "restart_required",
                percent: 100,
                message: pending
                  ? "Koed could not confirm the update. Restart your Mac, then open Koed from Applications."
                  : "The update is staged. Quit Koed, then open it again from Applications."
              }
            : prepared && !(error instanceof UpdatePreparationError)
              ? {
                  phase: "failed",
                  percent: 0,
                  message:
                    "Koed could not install the verified update. Retry or use the manual installer. If local services stopped, choose Start Koed."
                }
              : {
                  phase: "blocked",
                  percent: 100,
                  message: options.preparationMessage(error)
                };
        publish();
      } finally {
        clearTimeout(slow);
      }
    })();
  };
  return {
    current,
    download,
    install,
    check: async () => {
      if (!selected || selected.transfer.phase === "failed")
        await discovery.check();
      return current();
    },
    subscribe(listener: (value: DesktopUpdateState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsub();
      selected?.controller.abort();
      selected = null;
      listeners.clear();
      discovery.dispose();
      void transport
        .dispose()
        .catch(() =>
          console.warn("Could not clean up the Desktop update download.")
        );
    }
  };
}

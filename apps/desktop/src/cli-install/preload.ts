import type { IpcRenderer } from "electron";
import {
  cliInstallCommandChannel,
  cliInstallProgressChannel,
  type CliInstallApi,
  type CliInstallCommand,
  type CliInstallProgressEnvelope
} from "./protocol.js";

export function createCliInstallPreloadApi(
  ipc: Pick<IpcRenderer, "invoke" | "on" | "removeListener">
): CliInstallApi {
  const invoke = (command: CliInstallCommand) =>
    ipc.invoke(cliInstallCommandChannel, command);
  return Object.freeze<CliInstallApi>({
    getStatus: () => invoke({ operation: "status" }),
    installPrivacy: (consent, offlineSource) =>
      invoke({
        operation: "install",
        consent,
        ...(offlineSource ? { offlineSource } : {})
      }),
    cancel: () => invoke({ operation: "cancel" }),
    selectOffline: () => invoke({ operation: "select-offline" }),
    launcher: async (operation, options) => {
      if (operation === "install") {
        if (
          options?.consent !== true ||
          Object.keys(options).some((key) => key !== "consent")
        )
          throw new Error(
            "Launcher installation requires explicit consent and a Desktop-selected destination."
          );
        return invoke({ operation: "launcher-install", consent: true });
      }
      return invoke({ operation: `launcher-${operation}` });
    },
    updatePath: async (operationKind, consent) => {
      if (operationKind !== "remove")
        throw new Error("Add to PATH through Install command line.");
      await invoke({ operation: "path-update", operationKind, consent });
    },
    subscribe: (listener) => {
      if (typeof listener !== "function")
        throw new TypeError("CLI install progress listener is required.");
      let active = true;
      const wrapped = (_event: unknown, value: CliInstallProgressEnvelope) => {
        if (active) listener(value);
      };
      ipc.on(cliInstallProgressChannel, wrapped);
      return () => {
        active = false;
        ipc.removeListener(cliInstallProgressChannel, wrapped);
      };
    }
  });
}

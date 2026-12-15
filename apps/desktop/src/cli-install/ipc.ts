import type { IpcMain, IpcMainInvokeEvent, MessageBoxOptions } from "electron";
import type {
  DesktopCliInstallManager,
  LauncherInstallPlan
} from "./manager.js";
import { desktopRendererOrigin } from "../ipc/protocol.js";
import {
  cliInstallCommandChannel,
  cliInstallProgressChannel,
  type CliInstallCommand,
  type PrivacyOfflineSource
} from "./protocol.js";

const trusted = (
  event: IpcMainInvokeEvent,
  origins: ReadonlySet<string>
): boolean => {
  try {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)
      return false;
    return origins.has(desktopRendererOrigin(event.senderFrame.url));
  } catch {
    return false;
  }
};

const parseCommand = (value: unknown): CliInstallCommand => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid CLI install command.");
  const command = value as Record<string, unknown>;
  switch (command.operation) {
    case "status":
    case "cancel":
    case "select-offline":
    case "launcher-inspect":
    case "launcher-remove":
    case "launcher-cancel-pending":
      return { operation: command.operation } as CliInstallCommand;
    case "install":
      if (
        typeof command.consent !== "boolean" ||
        (command.offlineSource !== undefined &&
          (!command.offlineSource ||
            typeof command.offlineSource !== "object" ||
            Array.isArray(command.offlineSource) ||
            Object.keys(command.offlineSource).length !== 2 ||
            !["archivePath", "manifestPath"].every(
              (key) =>
                typeof (command.offlineSource as Record<string, unknown>)[
                  key
                ] === "string" &&
                (
                  (command.offlineSource as Record<string, unknown>)[
                    key
                  ] as string
                ).length > 0
            )))
      )
        throw new Error("Invalid Privacy Filter install request.");
      return {
        operation: "install",
        consent: command.consent,
        ...(command.offlineSource
          ? { offlineSource: command.offlineSource as PrivacyOfflineSource }
          : {})
      };
    case "launcher-install":
      if (
        typeof command.consent !== "boolean" ||
        command.destination !== undefined
      )
        throw new Error("Launcher destination must be chosen in Desktop.");
      if (!command.consent)
        throw new Error("Launcher installation requires explicit consent.");
      return { operation: "launcher-install", consent: true };
    case "path-update":
      if (command.operationKind === "add")
        throw new Error("Add to PATH through Install command line.");
      if (
        command.operationKind !== "remove" ||
        typeof command.consent !== "boolean"
      )
        throw new Error("Invalid PATH update request.");
      return {
        operation: "path-update",
        operationKind: command.operationKind,
        consent: command.consent
      };
    default:
      throw new Error("Unsupported CLI install operation.");
  }
};

const launcherInstallDialog = (
  plan: LauncherInstallPlan
): MessageBoxOptions => ({
  type: "question",
  title: "Install Koed command line",
  message: "Install the Koed launcher and add its directory to PATH?",
  detail: [
    `Launcher: ${plan.destination}`,
    `PATH directory: ${plan.pathDirectory}`,
    "",
    "Add or keep the Koed-managed PATH block in:",
    ...plan.startupFiles,
    ...(plan.previousPathDirectory
      ? [
          "",
          `Remove any unchanged Koed-managed PATH block for ${plan.previousPathDirectory} from:`,
          ...plan.cleanupFiles
        ]
      : []),
    "",
    "The directory is appended to PATH; existing commands earlier in PATH take precedence."
  ].join("\n"),
  buttons: ["Cancel", "Install"],
  defaultId: 0,
  cancelId: 0,
  noLink: true
});

export const registerCliInstallIpc = (input: {
  ipcMain: Pick<IpcMain, "handle">;
  allowedRendererOrigins: ReadonlySet<string>;
  manager: DesktopCliInstallManager;
  confirmLauncherInstall(options: MessageBoxOptions): Promise<boolean>;
}): void => {
  input.ipcMain.handle(
    cliInstallCommandChannel,
    async (event, value: unknown) => {
      if (!trusted(event, input.allowedRendererOrigins))
        throw new Error("Untrusted Desktop IPC sender.");
      const command = parseCommand(value);
      switch (command.operation) {
        case "status":
          return input.manager.getStatus();
        case "install":
          return input.manager.installPrivacy(
            command.consent,
            command.offlineSource
          );
        case "cancel":
          return input.manager.cancel();
        case "select-offline":
          return input.manager.selectOffline();
        case "launcher-inspect":
          return input.manager.launcher("inspect");
        case "launcher-install":
          return input.manager.installLauncherWithConsent((plan) =>
            input.confirmLauncherInstall(launcherInstallDialog(plan))
          );
        case "launcher-remove":
          return input.manager.launcher("remove");
        case "launcher-cancel-pending":
          return input.manager.launcher("cancel-pending");
        case "path-update":
          return input.manager.updatePath(
            command.operationKind,
            command.consent
          );
      }
    }
  );
};

export const sendCliInstallProgress = (
  manager: DesktopCliInstallManager,
  send: (channel: string, value: unknown) => void
): void => {
  manager.setProgressListener((progress) =>
    send(cliInstallProgressChannel, progress)
  );
};

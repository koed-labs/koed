import { createAccountPreloadApi } from "./ipc/account-preload.js";
import { createDesktopKinPreloadApi } from "./ipc/desktop-kin-preload.js";
import { historyChannel } from "./ipc/history-channel.js";
import { performanceChannel } from "./ipc/performance-channel.js";
import {
  presentationPreferencesGetChannel,
  presentationPreferencesSetChannel
} from "./ipc/protocol.js";
import type { PresentationPreferencesApi } from "./ipc/presentation-preferences-protocol.js";
import { accelerationChannel } from "./ipc/acceleration-protocol.js";
import type { AccelerationChoice } from "@koed-labs/server";
import { contextBridge, ipcRenderer } from "electron";
import type {
  CollaborationCommandResult,
  CollaborationRendererCommand,
  CollaborationRendererEvent
} from "@koed-labs/shared/collaboration";
import {
  collaborationCommandResultSchema,
  collaborationRendererCommandSchema,
  collaborationRendererEventSchema
} from "@koed-labs/shared/collaboration";
import { createPersonalMemoryPreloadApi } from "./ipc/personal-memory-preload.js";
import { createV1StatePreloadApi } from "./ipc/v1-state-preload.js";
import { createManagedConversationPreloadApi } from "./ipc/managed-conversation-preload.js";
import { createLocalAiClientPreloadApi } from "./ipc/local-ai-client-preload.js";
import { createManagedProjectPreloadApi } from "./ipc/managed-project-preload.js";
import { createPersonalDevicePairingPreloadApi } from "./ipc/personal-device-pairing-preload.js";
import { createDesktopUpdatePreloadApi } from "./ipc/update-preload.js";
import {
  desktopFeatureFlagsFromEnvironment,
  desktopTourPreviewArgument
} from "./ipc/desktop-feature-flags.js";
import {
  cliInstallCommandChannel,
  cliInstallProgressChannel
} from "./cli-install/protocol.js";
import {
  clipboardWriteChannel,
  desktopCommandNames,
  hardwareAccelerationGetChannel,
  hardwareAccelerationSetChannel,
  launchAtStartupGetChannel,
  launchAtStartupSetChannel,
  desktopStatusChangedChannel,
  desktopRendererProbeChannel,
  setupCommandChannel,
  setupProgressEventChannel,
  themePreferenceGetChannel,
  themePreferenceSetChannel
} from "./ipc/protocol.js";

// The preload can respond while the page still loads its resources.
ipcRenderer.on(desktopRendererProbeChannel, ({ ports }) => {
  const port = ports[0];
  port?.postMessage(null);
  port?.close();
});

const invokeChannel = "koed:invoke";
const collaborationCommandChannel = "koed:collaboration:command";
const collaborationEventChannel = "koed:collaboration:event";
const allowedDesktopCommandNames = new Set<string>(desktopCommandNames);
contextBridge.exposeInMainWorld("koedDesktop", {
  macTitleBar: process.platform === "darwin",
  account: createAccountPreloadApi(
    (channel, value) => ipcRenderer.invoke(channel, value),
    ipcRenderer
  ),
  featureFlags: desktopFeatureFlagsFromEnvironment(process.env),
  previewSidebarTour: process.argv.includes(desktopTourPreviewArgument),
  kin: createDesktopKinPreloadApi(ipcRenderer),
  invoke: (command: string, args?: Record<string, unknown>) => {
    if (!allowedDesktopCommandNames.has(command)) {
      throw new Error("Unsupported Desktop command.");
    }
    return ipcRenderer.invoke(invokeChannel, command, args);
  },
  v1State: createV1StatePreloadApi((channel, value) =>
    ipcRenderer.invoke(channel, value)
  ),
  updates: createDesktopUpdatePreloadApi(
    (channel, value) => ipcRenderer.invoke(channel, value),
    {
      on: (channel, listener) => ipcRenderer.on(channel, listener),
      removeListener: (channel, listener) =>
        ipcRenderer.removeListener(channel, listener)
    }
  ),
  personalMemory: createPersonalMemoryPreloadApi(
    (channel, value) => ipcRenderer.invoke(channel, value),
    {
      on: (channel, listener) => ipcRenderer.on(channel, listener),
      removeListener: (channel, listener) =>
        ipcRenderer.removeListener(channel, listener)
    },
    process.env.KOED_RECOMMENDATIONS_PREVIEW === "1"
  ),
  managedConversations: createManagedConversationPreloadApi((channel, value) =>
    ipcRenderer.invoke(channel, value)
  ),
  localAiClients: createLocalAiClientPreloadApi((channel, value) =>
    ipcRenderer.invoke(channel, value)
  ),
  managedProject: createManagedProjectPreloadApi(
    (channel, value) => ipcRenderer.invoke(channel, value),
    {
      on: (channel, listener) => ipcRenderer.on(channel, listener),
      removeListener: (channel, listener) =>
        ipcRenderer.removeListener(channel, listener)
    }
  ),
  clipboard: Object.freeze({
    writeText: (value: string): Promise<void> =>
      ipcRenderer.invoke(clipboardWriteChannel, value)
  }),
  devices: createPersonalDevicePairingPreloadApi(
    (channel, value) => ipcRenderer.invoke(channel, value),
    {
      on: (channel, listener) => ipcRenderer.on(channel, listener),
      removeListener: (channel, listener) =>
        ipcRenderer.removeListener(channel, listener)
    }
  ),
  theme: Object.freeze({
    get: () => ipcRenderer.invoke(themePreferenceGetChannel),
    set: (preference: "light" | "dark" | "system") =>
      ipcRenderer.invoke(themePreferenceSetChannel, preference)
  }),
  presentationPreferences: Object.freeze<PresentationPreferencesApi>({
    get: () => ipcRenderer.invoke(presentationPreferencesGetChannel),
    set: (value) => ipcRenderer.invoke(presentationPreferencesSetChannel, value)
  }),
  history: Object.freeze({
    confirm: (choice: import("./ipc/history-channel.js").HistoryConfirmation) =>
      ipcRenderer.invoke(historyChannel, { operation: "confirm", choice }),
    inspect: () => ipcRenderer.invoke(historyChannel, { operation: "inspect" }),
    apply: (choice: import("@koed-labs/server").HistoryChoice) =>
      ipcRenderer.invoke(historyChannel, { operation: "apply", choice })
  }),
  performance: Object.freeze({
    inspect: () =>
      ipcRenderer.invoke(performanceChannel, { operation: "inspect" }),
    apply: (choice: import("@koed-labs/server").PerformanceChoice) =>
      ipcRenderer.invoke(performanceChannel, { operation: "apply", choice })
  }),
  acceleration: Object.freeze({
    inspect: (refresh = false) =>
      ipcRenderer.invoke(accelerationChannel, {
        operation: "inspect",
        refresh
      }),
    apply: (choice: AccelerationChoice) =>
      ipcRenderer.invoke(accelerationChannel, { operation: "apply", choice }),
    cancel: (operationId: string) =>
      ipcRenderer.invoke(accelerationChannel, {
        operation: "cancel",
        operationId
      })
  }),
  hardwareAcceleration: Object.freeze({
    get: () => ipcRenderer.invoke(hardwareAccelerationGetChannel),
    set: (enabled: boolean) =>
      ipcRenderer.invoke(hardwareAccelerationSetChannel, enabled)
  }),
  launchAtStartup: Object.freeze({
    get: () => ipcRenderer.invoke(launchAtStartupGetChannel),
    set: (enabled: boolean) =>
      ipcRenderer.invoke(launchAtStartupSetChannel, enabled)
  }),
  cliInstall: Object.freeze({
    getStatus: () =>
      ipcRenderer.invoke(cliInstallCommandChannel, { operation: "status" }),
    installPrivacy: (consent: boolean, offlinePath?: string) =>
      ipcRenderer.invoke(cliInstallCommandChannel, {
        operation: "install",
        consent,
        ...(offlinePath ? { offlinePath } : {})
      }),
    cancel: () =>
      ipcRenderer.invoke(cliInstallCommandChannel, { operation: "cancel" }),
    selectOffline: () =>
      ipcRenderer.invoke(cliInstallCommandChannel, {
        operation: "select-offline"
      }),
    launcher: (
      operation: "inspect" | "install" | "remove" | "cancel-pending",
      options?: { consent?: boolean; destination?: string }
    ) =>
      ipcRenderer.invoke(
        cliInstallCommandChannel,
        operation === "inspect"
          ? { operation: "launcher-inspect" }
          : operation === "remove"
            ? { operation: "launcher-remove" }
            : operation === "cancel-pending"
              ? { operation: "launcher-cancel-pending" }
              : { operation: "launcher-install", ...options }
      ),
    updatePath: (operationKind: "add" | "remove", consent: boolean) =>
      ipcRenderer.invoke(cliInstallCommandChannel, {
        operation: "path-update",
        operationKind,
        consent
      }),
    subscribe: (listener: (progress: unknown) => void) => {
      if (typeof listener !== "function")
        throw new TypeError("CLI install progress listener is required.");
      let active = true;
      const wrapped = (_event: unknown, value: unknown) => {
        if (active) listener(value);
      };
      ipcRenderer.on(cliInstallProgressChannel, wrapped);
      return () => {
        active = false;
        ipcRenderer.removeListener(cliInstallProgressChannel, wrapped);
      };
    }
  }),
  setup: Object.freeze({
    inspect: () => ipcRenderer.invoke(setupCommandChannel, "inspect"),
    run: (
      choice?: AccelerationChoice,
      options?: { acknowledgeOperatorProcessing?: true }
    ) => ipcRenderer.invoke(setupCommandChannel, "run", choice, options),
    subscribe: (listener: (snapshot: unknown) => void) => {
      if (typeof listener !== "function") {
        throw new TypeError("Setup progress listener is required.");
      }
      let active = true;
      const wrapped = (_ipcEvent: unknown, snapshot: unknown) => {
        if (active) listener(snapshot);
      };
      ipcRenderer.on(setupProgressEventChannel, wrapped);
      return () => {
        active = false;
        ipcRenderer.removeListener(setupProgressEventChannel, wrapped);
      };
    }
  }),
  status: Object.freeze({
    subscribe: (listener: () => void) => {
      if (typeof listener !== "function") {
        throw new TypeError("Desktop status listener is required.");
      }
      let active = true;
      const wrapped = () => {
        if (active) listener();
      };
      ipcRenderer.on(desktopStatusChangedChannel, wrapped);
      return () => {
        active = false;
        ipcRenderer.removeListener(desktopStatusChangedChannel, wrapped);
      };
    }
  }),
  collaboration: Object.freeze({
    command: async (
      value: CollaborationRendererCommand
    ): Promise<CollaborationCommandResult> => {
      const command = collaborationRendererCommandSchema.parse(value);
      const result: unknown = await ipcRenderer.invoke(
        collaborationCommandChannel,
        command
      );
      const parsed = collaborationCommandResultSchema.parse(result);
      if (
        parsed.requestId !== command.requestId ||
        parsed.command !== command.command
      ) {
        throw new Error("Invalid collaboration command correlation.");
      }
      return parsed;
    },
    subscribe: (listener: (event: CollaborationRendererEvent) => void) => {
      if (typeof listener !== "function") {
        throw new TypeError("Collaboration event listener is required.");
      }
      let active = true;
      const wrapped = (_ipcEvent: unknown, value: unknown) => {
        if (!active) return;
        const event = collaborationRendererEventSchema.safeParse(value);
        if (!event.success) return;
        listener(event.data);
      };
      ipcRenderer.on(collaborationEventChannel, wrapped);
      return () => {
        active = false;
        ipcRenderer.removeListener(collaborationEventChannel, wrapped);
      };
    }
  })
});

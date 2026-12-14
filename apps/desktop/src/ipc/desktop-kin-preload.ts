import type { IpcRenderer } from "electron";
import {
  floatingKinChannels as channels,
  type DesktopKinBridge,
  type KinPresentation,
  type KinSurfaceBridge
} from "./floating-kin-protocol.js";

type KinIpc = Pick<IpcRenderer, "invoke" | "send" | "on" | "removeListener">;

export function createKinSurfacePreloadApi(ipc: KinIpc) {
  return {
    activity: (revision) => ipc.invoke(channels.activity, revision),
    preview: (input, revision) => ipc.invoke(channels.preview, input, revision),
    summarize: (input, revision) =>
      ipc.invoke(channels.summarize, input, revision),
    cancel: (revision) => ipc.invoke(channels.cancel, revision),
    latest: (target, revision) => ipc.invoke(channels.latest, target, revision),
    reopen: (target, revision) => ipc.invoke(channels.reopen, target, revision),
    recentConversationSummary: {
      read: (id, revision) =>
        ipc.invoke(channels.readRecentConversationSummary, id, revision),
      refresh: (id, revision) =>
        ipc.invoke(channels.refreshRecentConversationSummary, id, revision)
    },
    onPresentation(listener) {
      let changed = false;
      const receive = (_event: unknown, presentation: KinPresentation) => {
        changed = true;
        listener(presentation);
      };
      ipc.on(channels.presentationChanged, receive);
      void ipc
        .invoke(channels.presentation)
        .then((state: KinPresentation) => {
          if (!changed) listener(state);
        })
        .catch((error: unknown) =>
          console.warn("Chief of Staff placement is unavailable.", error)
        );
      return () => {
        changed = true;
        ipc.removeListener(channels.presentationChanged, receive);
      };
    }
  } satisfies KinSurfaceBridge;
}

export function createDesktopKinPreloadApi(ipc: KinIpc): DesktopKinBridge {
  return {
    ...createKinSurfacePreloadApi(ipc),
    readPageSummaryBatch: (targets) =>
      ipc.invoke(channels.readPageSummaryBatch, targets),
    conversationSummary: {
      read: (sessionId) =>
        ipc.invoke(channels.readConversationSummary, sessionId),
      refresh: (sessionId) =>
        ipc.invoke(channels.refreshConversationSummary, sessionId)
    },
    projectSummary: {
      read: (projectId) => ipc.invoke(channels.readProjectSummary, projectId),
      refresh: (projectId) =>
        ipc.invoke(channels.refreshProjectSummary, projectId)
    },
    setRecallCatalog: (catalog) => ipc.send(channels.setRecallCatalog, catalog),
    setShellVisible: (visible) => ipc.send(channels.setShellVisible, visible),
    onOpenAiModels(listener) {
      const receive = (_event: unknown, id: unknown) => {
        if (typeof id === "number" && Number.isSafeInteger(id)) {
          listener(() => ipc.send(channels.acknowledgeNavigation, id));
        }
      };
      ipc.on(channels.showAiModels, receive);
      return () => ipc.removeListener(channels.showAiModels, receive);
    },
    onOpenSummarySettings(listener) {
      const receive = (_event: unknown, id: unknown) => {
        if (typeof id === "number" && Number.isSafeInteger(id)) {
          listener(() => ipc.send(channels.acknowledgeNavigation, id));
        }
      };
      ipc.on(channels.showSummarySettings, receive);
      return () => ipc.removeListener(channels.showSummarySettings, receive);
    },
    onOpenRecall(listener) {
      const receive = (
        _event: unknown,
        taskId: unknown,
        scope: unknown,
        id: unknown
      ) => {
        if (
          typeof taskId === "string" &&
          typeof scope === "string" &&
          typeof id === "number" &&
          Number.isSafeInteger(id)
        ) {
          listener(taskId, scope, () =>
            ipc.send(channels.acknowledgeNavigation, id)
          );
        }
      };
      ipc.on(channels.showRecall, receive);
      return () => ipc.removeListener(channels.showRecall, receive);
    },
    onOpenConversation(listener) {
      const receive = (_event: unknown, sessionId: unknown, id: unknown) => {
        if (
          typeof sessionId === "string" &&
          typeof id === "number" &&
          Number.isSafeInteger(id)
        ) {
          listener(sessionId, () =>
            ipc.send(channels.acknowledgeNavigation, id)
          );
        }
      };
      ipc.on(channels.showConversation, receive);
      return () => ipc.removeListener(channels.showConversation, receive);
    },
    confirmPresentation: (revision) =>
      ipc.send(channels.confirmPresentation, revision)
  };
}

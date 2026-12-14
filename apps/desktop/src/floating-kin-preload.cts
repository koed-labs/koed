import { contextBridge, ipcRenderer } from "electron";
import { createKinSurfacePreloadApi } from "./ipc/desktop-kin-preload.js";
import { subscribeToMainWindowFocus } from "./ipc/floating-kin-focus.js";
import {
  floatingKinChannels as channels,
  type FloatingKinBridge
} from "./ipc/floating-kin-protocol.js";

const bridge: FloatingKinBridge = {
  ...createKinSurfacePreloadApi(ipcRenderer),
  liveRecall: (revision) => ipcRenderer.invoke(channels.liveRecall, revision),
  completeExit: (revision) => ipcRenderer.send(channels.completeExit, revision),
  openDesktop: (revision) => ipcRenderer.send(channels.openDesktop, revision),
  openRecall: (revision, taskId) =>
    ipcRenderer.send(channels.openRecall, revision, taskId),
  openAiModels: (revision) => ipcRenderer.send(channels.openAiModels, revision),
  openSummarySettings: (revision) =>
    ipcRenderer.send(channels.openSummarySettings, revision),
  openConversation: (revision, sessionId) =>
    ipcRenderer.send(channels.openConversation, revision, sessionId),
  setInteractive: (interactive) =>
    ipcRenderer.send(channels.setInteractive, interactive),
  setSize: (size) => ipcRenderer.send(channels.setSize, size),
  drag: (input) => ipcRenderer.send(channels.drag, input),
  onMainWindowFocus: (listener) =>
    subscribeToMainWindowFocus(
      listener,
      () => ipcRenderer.invoke(channels.mainWindowFocused),
      (receive) => {
        const change = (_event: unknown, focused: unknown) => receive(focused);
        ipcRenderer.on(channels.mainWindowFocusChanged, change);
        return () =>
          ipcRenderer.removeListener(channels.mainWindowFocusChanged, change);
      }
    )
};

contextBridge.exposeInMainWorld("floatingKin", Object.freeze(bridge));

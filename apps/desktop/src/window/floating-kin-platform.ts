import type { BrowserWindowConstructorOptions } from "electron";

export const supportsFloatingKin = (platform: NodeJS.Platform): boolean =>
  platform === "darwin" || platform === "win32";

export const floatingKinPlatformOptions = (
  platform: NodeJS.Platform
): BrowserWindowConstructorOptions =>
  platform === "darwin"
    ? { type: "panel", acceptFirstMouse: true, hiddenInMissionControl: true }
    : {};

export const configureFloatingKinWorkspaces = (
  platform: NodeJS.Platform,
  window: {
    setVisibleOnAllWorkspaces: (
      visible: boolean,
      options: {
        visibleOnFullScreen: boolean;
        skipTransformProcessType: boolean;
      }
    ) => void;
  }
): void => {
  if (platform !== "darwin") return;
  window.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true
  });
};

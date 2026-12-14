import type { BrowserWindowConstructorOptions } from "electron";
import { resolve } from "node:path";
import { desktopTourPreviewArgument } from "../ipc/desktop-feature-flags.js";

export const createMainWindowOptions = (
  appDir: string,
  iconPath?: string,
  backgroundColor = "#fbfbfa",
  previewSidebarTour = false,
  platform: NodeJS.Platform = process.platform
): BrowserWindowConstructorOptions => ({
  title: "Koed",
  width: 1320,
  height: 900,
  minWidth: 960,
  minHeight: 640,
  icon: iconPath,
  backgroundColor,
  show: false,
  ...(platform === "darwin"
    ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 14 } }
    : {}),
  webPreferences: {
    preload: resolve(appDir, "preload.cjs"),
    ...(previewSidebarTour && {
      additionalArguments: [desktopTourPreviewArgument]
    }),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true
  }
});

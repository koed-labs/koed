import type { BrowserWindowConstructorOptions } from "electron";
import { resolve } from "node:path";

export const createMainWindowOptions = (
  appDir: string,
  iconPath?: string,
  backgroundColor = "#fbfbfa",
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
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true
  }
});

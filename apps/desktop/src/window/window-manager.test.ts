import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { createMainWindowOptions } from "./window-manager.js";

describe("Desktop main window security", () => {
  it("isolates and sandboxes the renderer without Node access", () => {
    const directory = resolve("Koed Desktop", "dist-electron");
    const options = createMainWindowOptions(directory);

    expect(options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    });
    expect(options.webPreferences?.preload).toBe(
      join(directory, "preload.cjs")
    );
    expect(options.webPreferences).not.toHaveProperty("enableRemoteModule");
  });

  it("uses the supplied theme color before renderer paint", () => {
    expect(
      createMainWindowOptions("/opt/koed/desktop", undefined, "#181817")
        .backgroundColor
    ).toBe("#181817");
  });

  it("insets the native macOS controls and preserves the system frame on Linux", () => {
    expect(
      createMainWindowOptions(
        "/opt/koed/desktop",
        undefined,
        undefined,
        false,
        "darwin"
      )
    ).toMatchObject({
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 14, y: 14 }
    });
    expect(
      createMainWindowOptions(
        "/opt/koed/desktop",
        undefined,
        undefined,
        false,
        "linux"
      )
    ).not.toHaveProperty("titleBarStyle");
  });

  it("passes the tour preview to the preload only when enabled", () => {
    const appDir = "/opt/koed/desktop";
    expect(
      createMainWindowOptions(appDir).webPreferences?.additionalArguments
    ).toBeUndefined();
    expect(
      createMainWindowOptions(appDir, undefined, undefined, true).webPreferences
        ?.additionalArguments
    ).toEqual(["--koed-preview-sidebar-tour"]);
  });
});

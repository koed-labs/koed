import { describe, expect, it, vi } from "vitest";
import {
  configureFloatingKinWorkspaces,
  floatingKinPlatformOptions,
  supportsFloatingKin
} from "./floating-kin-platform.js";

describe("floating Kin platform integration", () => {
  it.each([
    ["darwin", true],
    ["win32", true],
    ["linux", false]
  ] as const)("reports support for %s", (platform, supported) => {
    expect(supportsFloatingKin(platform)).toBe(supported);
  });

  it("keeps the macOS panel and workspace settings", () => {
    expect(floatingKinPlatformOptions("darwin")).toEqual({
      type: "panel",
      acceptFirstMouse: true,
      hiddenInMissionControl: true
    });
    const setVisibleOnAllWorkspaces = vi.fn();
    configureFloatingKinWorkspaces("darwin", { setVisibleOnAllWorkspaces });
    expect(setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true
    });
  });

  it("uses a standard window on Windows without macOS workspace calls", () => {
    expect(floatingKinPlatformOptions("win32")).toEqual({});
    const setVisibleOnAllWorkspaces = vi.fn();
    configureFloatingKinWorkspaces("win32", { setVisibleOnAllWorkspaces });
    expect(setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
  });
});

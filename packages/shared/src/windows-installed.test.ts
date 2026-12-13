import { describe, expect, it } from "vitest";
import { installedWindowsProfileRequest } from "./windows-installed.js";

describe("installed Windows Desktop profile selection", () => {
  const slot = "test-0123456789abcdef01234567";
  const smoke = { argv: ["Koed.exe", "--koed-private-smoke"], connected: true };
  const normal = { argv: ["Koed.exe"], connected: false };

  it("opens the same profile on first setup and subsequent normal launches", () => {
    expect(installedWindowsProfileRequest(normal, {})).toEqual({
      slot: "desktop",
      kind: "launch-independent"
    });
  });

  it.each(["--background", "koed://pairing", "--user-data-dir=test"])(
    "only reopens existing data on an indirect launch (%s)",
    (arg) => {
      expect(
        installedWindowsProfileRequest(
          { ...normal, argv: ["Koed.exe", arg] },
          {}
        )
      ).toEqual({ slot: "desktop", kind: "reopen-independent" });
    }
  );

  it("does not use the installed profile for a private smoke run", () => {
    expect(() => installedWindowsProfileRequest(smoke, {})).toThrow();
  });

  it("does not accept a development or inherited child selection as the Desktop profile", () => {
    expect(() =>
      installedWindowsProfileRequest(normal, {
        KOED_WINDOWS_DEV_PROFILE: "fresh:test"
      })
    ).toThrow();
    expect(() =>
      installedWindowsProfileRequest(normal, {
        KOED_WINDOWS_DESKTOP_SLOT: slot
      })
    ).toThrow();
  });
});

import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { metalDeviceAvailable } from "./metal-device.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

it("requires an affirmative response from a bounded system Metal probe", () => {
  const run = vi.mocked(execFileSync);
  run.mockReturnValueOnce("available\n");
  expect(metalDeviceAvailable()).toBe(true);
  expect(run).toHaveBeenCalledWith(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", expect.stringContaining("newCommandQueue")],
    expect.objectContaining({
      timeout: 2000,
      env: { PATH: "/usr/bin:/bin", LANG: "C" }
    })
  );
  for (const output of [
    "unavailable",
    "",
    "device available",
    "available\nerror"
  ]) {
    run.mockReturnValueOnce(output);
    expect(metalDeviceAvailable()).toBe(false);
  }
  run.mockImplementationOnce(() => {
    throw new Error("Device probe blocked");
  });
  expect(metalDeviceAvailable()).toBe(false);
});

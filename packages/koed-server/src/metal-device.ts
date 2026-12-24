import { execFileSync } from "node:child_process";

// Before the Swift payload exists, use the macOS Objective-C bridge to ask
// Metal directly. No developer tools, model files or user scripts are needed.
// The staged server must still pass its own device and inference checks.
const checkQueue = `
  ObjC.import("Metal");
  const device = $.MTLCreateSystemDefaultDevice();
  device && !device.isNil() && !device.newCommandQueue.isNil() ? "available" : "unavailable";
`;

export function metalDeviceAvailable(): boolean {
  try {
    return (
      execFileSync(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", checkQueue],
        {
          encoding: "utf8",
          cwd: "/",
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: 1024,
          timeout: 2000,
          killSignal: "SIGKILL"
        }
      ).trim() === "available"
    );
  } catch {
    return false;
  }
}

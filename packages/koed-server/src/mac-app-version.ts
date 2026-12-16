import { spawnSync } from "node:child_process";
import path from "node:path";

/** Read bundle metadata without launching the application. */
export function readMacAppVersion(executable: string): string | null {
  const plist = path.resolve(path.dirname(executable), "..", "Info.plist");
  const result = spawnSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleShortVersionString", plist],
    { timeout: 1000, maxBuffer: 4096, encoding: "utf8" }
  );
  const version = result.status === 0 ? result.stdout.trim() : "";
  return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
}

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, win32 } from "node:path";
import { promisify } from "node:util";
import type { LauncherStatus } from "./launcher.js";

type Operation = "inspect" | "add" | "remove";
export interface WindowsPathStatus {
  configured: boolean;
  managed: boolean;
}
export interface WindowsCommandLine {
  launcher: () => string;
  path: (operation: Operation, directory: string) => Promise<WindowsPathStatus>;
}

export async function inspectWindowsCommand(
  command: WindowsCommandLine,
  version: string,
  operation: Operation = "inspect"
): Promise<LauncherStatus> {
  const destination = command.launcher();
  const directory = win32.dirname(destination);
  if (
    !/^[a-z]:\\/i.test(directory) ||
    /[;"%\r\n]/.test(directory) ||
    win32.basename(destination) !== "koed.exe"
  )
    throw new Error("The installed Koed launcher path is not supported.");
  const status = await command.path(operation, directory);
  return {
    ownership: "koed",
    helper: "supported",
    target: "valid",
    template: "current",
    version,
    destination,
    fingerprint: null,
    // The current process can have a stale PATH after an edit. Only the
    // persisted Windows setting determines readiness for new terminals.
    pathVisible: false,
    pathConfigured: status.configured,
    windowsPath: status.managed
      ? "managed"
      : status.configured
        ? "external"
        : "absent"
  };
}

// Desktop and the uninstaller both read these scripts from the app archive.
const pathScript = (file: string) =>
  readFileSync(resolve(import.meta.dirname, "../../build", file), "utf8");

export async function windowsUserPath(
  operation: Operation,
  directory: string
): Promise<WindowsPathStatus> {
  const system = process.env.SystemRoot;
  if (process.platform !== "win32" || !system || !win32.isAbsolute(system))
    throw new Error("Windows system directory unavailable.");
  const script =
    "$ErrorActionPreference='Stop'; try {\n" +
    pathScript("windows-registry.ps1") +
    "\n" +
    pathScript("windows-path.ps1") +
    "\nInvoke-KoedPath $env:KOED_OPERATION $env:KOED_BIN" +
    "\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }";
  try {
    const { stdout } = await promisify(execFile)(
      win32.join(system, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 8192,
        encoding: "utf8",
        env: { ...process.env, KOED_BIN: directory, KOED_OPERATION: operation }
      }
    );
    const status = JSON.parse(stdout) as WindowsPathStatus;
    if (
      typeof status.configured !== "boolean" ||
      typeof status.managed !== "boolean"
    )
      throw new Error("Unexpected PATH response.");
    return status;
  } catch (cause) {
    const message = (cause as { stderr?: string }).stderr?.trim();
    throw new Error(message || "Could not check the Windows user PATH.", {
      cause
    });
  }
}

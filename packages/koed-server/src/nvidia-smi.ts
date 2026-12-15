import { accessSync, constants, statSync } from "node:fs";
import { win32 } from "node:path";

const systemRoot = process.env.SystemRoot || "C:\\Windows";
const system32 = win32.join(systemRoot, "System32");
export const windowsCudaDriver = win32.join(system32, "nvcuda.dll");
export function nvidiaProbeContext(
  platform: NodeJS.Platform,
  signal: AbortSignal
) {
  return platform === "win32"
    ? { cwd: system32, env: { SystemRoot: systemRoot, PATH: system32 }, signal }
    : {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
        signal
      };
}

// Keep discovery independent of the desktop launcher or shell's PATH. Native
// installations, NVIDIA containers and WSL expose the tool in different places.
const candidates = [
  "/usr/bin/nvidia-smi",
  "/bin/nvidia-smi",
  "/usr/local/bin/nvidia-smi",
  "/usr/local/nvidia/bin/nvidia-smi",
  "/usr/lib/wsl/lib/nvidia-smi"
];

export function resolveNvidiaSmi(
  platform: NodeJS.Platform = process.platform
): string | null {
  const locations =
    platform === "win32"
      ? [
          win32.join(system32, "nvidia-smi.exe"),
          win32.join(
            process.env.ProgramFiles || "C:\\Program Files",
            "NVIDIA Corporation",
            "NVSMI",
            "nvidia-smi.exe"
          )
        ]
      : candidates;
  for (const candidate of locations) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Missing, broken symlink or not executable: try the next system location.
    }
  }
  return null;
}

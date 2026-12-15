import { resolve } from "node:path";
import { installedWindowsAddons } from "@koed-labs/shared/windows-installed";
import { validateDesktopRuntimeCapability } from "./desktop-runtime-capability.js";

export function supportsWindowsClientSetup(capability: unknown) {
  return (
    validateDesktopRuntimeCapability(capability) &&
    capability.target.platform === "windows" &&
    capability.resourcesPath === resolve(process.execPath, "../resources")
  );
}

// Resolve the fixed packaged entry points independently on removal as well:
// removal must still work when the local services are stopped.
export function windowsClientConfig(koedHome: string, mcpName: string) {
  const installed = installedWindowsAddons();
  const dist = resolve(installed.resources, "koed-runtime/mcp-server/dist");
  return {
    nodeCommand: process.execPath,
    windowsLauncher: installed.captureHookLauncher(),
    mcpCliPath: resolve(dist, "cli.js"),
    captureHookPath: resolve(dist, "capture-hook.js"),
    koedHome,
    mcpName
  };
}

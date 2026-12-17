import { realpathSync } from "node:fs";
import { homedir, release } from "node:os";
import path from "node:path";
import type { GrokBuildInstallation } from "@koed-labs/shared/ai-client-connections";
import { resolveExecutablePath } from "./ai-client-registry.js";

export function supportsGrokBuild(
  installation: GrokBuildInstallation,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch
) {
  if (platform === "darwin") return arch === "arm64";
  return (
    installation === "cli" &&
    platform === "linux" &&
    (arch === "x64" || arch === "arm64")
  );
}

// WSL exposes Windows launchers on PATH. Keep both setup and Memory Model
// execution in the same Linux distribution as the CLI profile.
function isWsl(environment: NodeJS.ProcessEnv) {
  return (
    Boolean(environment.WSL_DISTRO_NAME || environment.WSL_INTEROP) ||
    (process.platform === "linux" && /microsoft/i.test(release()))
  );
}

export function isGrokBuildCliPath(
  environment: NodeJS.ProcessEnv,
  file: string
) {
  if (!path.isAbsolute(file)) return false;
  return (
    !isWsl(environment) || !/^\/mnt\/[a-z](?:\/|$)/i.test(path.normalize(file))
  );
}

export function resolveGrokBuildExecutable(environment: NodeJS.ProcessEnv) {
  const directories = [
    ...(environment.PATH ?? process.env.PATH ?? "").split(path.delimiter),
    path.join(environment.HOME ?? homedir(), ".local", "bin")
  ].filter((dir) => isGrokBuildCliPath(environment, dir));
  const executable = realpathSync(
    resolveExecutablePath("grok", { PATH: "" }, {}, directories)
  );
  if (
    !isGrokBuildCliPath(environment, executable) ||
    (isWsl(environment) && /\.exe$/i.test(executable))
  )
    throw new Error("Install Grok Build CLI inside WSL.");
  return executable;
}

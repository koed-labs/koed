import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export const platformExecutableSearchDirectories = (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): readonly string[] => {
  if (platform !== "darwin") return [];
  const home = environment.HOME ?? homedir();
  return [
    join(home, ".local", "bin"),
    join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin"
  ];
};

export const piExecutableSearchPath = (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): string | undefined => {
  if (platform !== "darwin") return environment.PATH || undefined;
  const directories = [
    ...(environment.PATH || "/usr/bin:/bin").split(delimiter),
    ...platformExecutableSearchDirectories(environment, platform),
    join(environment.HOME ?? homedir(), ".pi", "agent", "bin")
  ];
  // Discovery skips relative and empty entries; child processes must too.
  return [...new Set(directories.filter(isAbsolute))].join(delimiter);
};

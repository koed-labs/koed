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

const piDirectories = (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  allowRelative: boolean
): string[] => {
  const inherited =
    environment.PATH || (platform === "darwin" ? "/usr/bin:/bin" : "");
  const directories = inherited
    .split(platform === "win32" ? ";" : delimiter)
    .filter((entry) => entry && (allowRelative || isAbsolute(entry)));
  if (platform === "darwin") {
    const fallback = [
      ...platformExecutableSearchDirectories(environment, platform),
      join(environment.HOME ?? homedir(), ".pi", "agent", "bin")
    ];
    directories.push(...fallback.filter(isAbsolute));
  }
  return [...new Set(directories)];
};

export const piExecutableSearchDirectories = (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): readonly string[] => piDirectories(environment, platform, false);

export const piExecutableSearchPath = (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  { allowRelative = false } = {}
): string | undefined => {
  if (platform !== "darwin") return environment.PATH || undefined;
  // A literal colon is valid in a launcher path but cannot be escaped in PATH.
  return piDirectories(environment, platform, allowRelative)
    .filter((directory) => !directory.includes(delimiter))
    .join(delimiter);
};

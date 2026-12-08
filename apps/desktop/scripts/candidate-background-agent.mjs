import {
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { URL } from "node:url";

const plistName = "ai.koed.desktop.background-agent.plist";
const libraryPath = (app) => join(app, "Contents", "Library");
const agentsPath = (app) => join(libraryPath(app), "LaunchAgents");
const trustedPlist = () =>
  readFileSync(new URL("./candidate-background-agent.plist", import.meta.url));

const statIfPresent = (path) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
};

export function validateCandidateLaunchAgentSlot(app) {
  const library = statIfPresent(libraryPath(app));
  if (library && !library.isDirectory())
    throw new Error("Candidate bundle Library must be a directory");
  if (statIfPresent(agentsPath(app)))
    throw new Error("Candidate bundle must not supply LaunchAgents");
}

export function requireCandidateBackgroundAgentBridge(app) {
  let directory = join(app, "Contents");
  for (const part of ["Resources", "koed-runtime", "control"]) {
    directory = join(directory, part);
    if (!statIfPresent(directory)?.isDirectory())
      throw new Error("Missing packaged Background Agent bridge");
  }
  const bridge = statIfPresent(join(directory, "koed_background_xpc.node"));
  if (!bridge?.isFile() || !bridge.size)
    throw new Error("Missing packaged Background Agent bridge");
}

export function stageCandidateBackgroundAgent(app) {
  validateCandidateLaunchAgentSlot(app);
  const directory = agentsPath(app);
  mkdirSync(libraryPath(app), { recursive: true });
  mkdirSync(directory);
  writeFileSync(join(directory, plistName), trustedPlist(), {
    flag:
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    mode: 0o644
  });
}

const hasTrustedPlist = (path, expected) => {
  const stat = statIfPresent(path);
  return (
    stat?.isFile() &&
    stat.size === expected.length &&
    readFileSync(path).equals(expected)
  );
};

export function verifyCandidateBackgroundAgent(app, requested) {
  if (!requested) return validateCandidateLaunchAgentSlot(app);
  const directory = agentsPath(app);
  if (
    !statIfPresent(libraryPath(app))?.isDirectory() ||
    !statIfPresent(directory)?.isDirectory() ||
    readdirSync(directory).length !== 1 ||
    !hasTrustedPlist(join(directory, plistName), trustedPlist())
  )
    throw new Error(
      "Signed app must contain only the trusted Background Agent LaunchAgent plist"
    );
  requireCandidateBackgroundAgentBridge(app);
}

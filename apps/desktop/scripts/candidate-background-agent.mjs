import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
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

const arm64 = 0x0100_000c;
const machHeaderSize = 32;

function isArm64Addon(header, size) {
  if (
    header?.readUInt32LE(0) !== 0xfeedfacf ||
    header.readUInt32LE(4) !== arm64
  )
    return false;
  const type = header.readUInt32LE(12);
  const commands = header.readUInt32LE(16);
  const commandBytes = header.readUInt32LE(20);
  // MH_DYLIB or MH_BUNDLE with load commands that fit in the slice.
  return (
    (type === 6 || type === 8) &&
    commands > 0 &&
    commandBytes >= commands * 8 &&
    commandBytes <= size - machHeaderSize
  );
}

function hasUniversalArm64Slice(read, header, fileSize) {
  const magic = header.readUInt32BE(0);
  const fat64 = magic === 0xcafebabf;
  if (!fat64 && magic !== 0xcafebabe) return false;
  const count = header.readUInt32BE(4);
  if (count === 0 || count > 32) return false;
  const entrySize = fat64 ? 32 : 20;
  const table = read(8, count * entrySize);
  if (!table) return false;
  for (let index = 0; index < table.length; index += entrySize) {
    if (table.readUInt32BE(index) !== arm64) continue;
    const offset = fat64
      ? Number(table.readBigUInt64BE(index + 8))
      : table.readUInt32BE(index + 8);
    const size = fat64
      ? Number(table.readBigUInt64BE(index + 16))
      : table.readUInt32BE(index + 12);
    if (
      offset < 8 + table.length ||
      size < machHeaderSize ||
      size > fileSize - offset
    )
      continue;
    if (isArm64Addon(read(offset, machHeaderSize), size)) return true;
  }
  return false;
}

function hasArm64Bridge(path, size) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const read = (offset, length) => {
      if (length > size - offset) return undefined;
      const buffer = Buffer.alloc(length);
      return readSync(fd, buffer, 0, length, offset) === length
        ? buffer
        : undefined;
    };
    const header = read(0, machHeaderSize);
    return (
      !!header &&
      (isArm64Addon(header, size) || hasUniversalArm64Slice(read, header, size))
    );
  } finally {
    closeSync(fd);
  }
}

export function requireCandidateBackgroundAgentBridge(app) {
  let directory = join(app, "Contents");
  for (const part of ["Resources", "koed-runtime", "control"]) {
    directory = join(directory, part);
    if (!statIfPresent(directory)?.isDirectory())
      throw new Error("Missing packaged Background Agent bridge");
  }
  const path = join(directory, "koed_background_xpc.node");
  const bridge = statIfPresent(path);
  if (!bridge?.isFile() || !bridge.size)
    throw new Error("Missing packaged Background Agent bridge");
  if (!hasArm64Bridge(path, bridge.size))
    throw new Error(
      "Packaged Background Agent bridge requires an arm64 Mach-O slice"
    );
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

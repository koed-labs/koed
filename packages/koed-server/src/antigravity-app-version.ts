import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync
} from "node:fs";
import path from "node:path";
import { z } from "zod";

const asarHeader = z.object({
  files: z.object({
    "package.json": z.object({
      unpacked: z.literal(false).optional(),
      offset: z.string().regex(/^\d+$/),
      size: z
        .int()
        .min(2)
        .max(256 * 1024)
    })
  })
});
const manifestVersion = z.object({
  name: z.string().optional(),
  version: z.unknown()
});

// Linux and Windows store the application's package.json in an Electron
// ASAR archive. Read just the header and manifest without launching the App.
const readElectronAppVersion = (
  executable: string,
  windows: boolean
): unknown => {
  const archive = path.join(path.dirname(executable), "resources", "app.asar");
  const fd = openSync(archive, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return null;
    const prefix = Buffer.alloc(16);
    if (readSync(fd, prefix, 0, prefix.length, 0) !== prefix.length)
      return null;
    // Chromium Pickles wrap the header size, then the JSON header string.
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readInt32LE(12);
    if (
      prefix.readUInt32LE(0) !== 4 ||
      jsonSize < 2 ||
      headerSize !== 8 + Math.ceil(jsonSize / 4) * 4 ||
      headerSize > 16 * 1024 * 1024
    )
      return null;
    const json = Buffer.alloc(jsonSize);
    if (readSync(fd, json, 0, json.length, prefix.length) !== json.length)
      return null;
    const manifest = asarHeader.parse(JSON.parse(json.toString("utf8"))).files[
      "package.json"
    ];
    const position = 8 + headerSize + Number(manifest.offset);
    if (!Number.isSafeInteger(position)) return null;
    const contents = Buffer.alloc(manifest.size);
    if (
      readSync(fd, contents, 0, contents.length, position) !== contents.length
    )
      return null;
    const pkg = manifestVersion.parse(JSON.parse(contents.toString("utf8")));
    // Older Windows IDE installations also used Antigravity.exe.
    if (windows && pkg.name !== "antigravity") return null;
    return pkg.version;
  } finally {
    closeSync(fd);
  }
};

export const readAntigravityAppVersion = (
  executablePath: string,
  platform: NodeJS.Platform = process.platform
): string | null => {
  try {
    const executable = realpathSync(executablePath);
    let version: unknown;
    if (platform === "darwin") {
      const plist = path.resolve(path.dirname(executable), "..", "Info.plist");
      const result = spawnSync(
        "/usr/libexec/PlistBuddy",
        ["-c", "Print :CFBundleShortVersionString", plist],
        { timeout: 1000, maxBuffer: 4096, encoding: "utf8" }
      );
      version = result.status === 0 ? result.stdout.trim() : null;
    } else if (platform === "linux" || platform === "win32") {
      version = readElectronAppVersion(executable, platform === "win32");
    }
    return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)
      ? version
      : null;
  } catch {
    return null;
  }
};

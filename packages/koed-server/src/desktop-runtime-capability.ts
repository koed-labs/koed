import { createHash } from "node:crypto";
import { canonicalArtifactJson as canonicalJson } from "./artifact-canonical-json.mjs";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import process from "node:process";
import type { RuntimeOwner } from "./component-contract.js";
import { installedWindowsReader } from "./windows-desktop-reader-internal.js";
import { verifyWindowsComponentTree } from "./windows-component-tree-internal.js";

export interface DesktopRuntimeManifest {
  readonly schemaVersion: 1;
  readonly productVersion: string;
  readonly component: "base";
  readonly target: {
    platform: "macos" | "linux" | "windows";
    architecture: "arm64" | "x64";
  };
  readonly files: readonly {
    path: string;
    kind: "file" | "symlink";
    sha256: string;
  }[];
}

export interface DesktopRuntimeCapability {
  /** Where the verified bundle currently lives; may be a per-launch mount. */
  readonly resourcesPath: string;
  /**
   * Stable identity of the installation across launches. Equals
   * resourcesPath except under an AppImage, whose resources are mounted at a
   * new random path on every launch; there it is the AppImage file itself.
   * Ownership and persisted generation records use this, never the mount.
   */
  readonly installationPath: string;
  readonly productVersion: string;
  readonly bundleDigest: string;
  readonly manifest: DesktopRuntimeManifest;
  readonly target: DesktopRuntimeManifest["target"];
}

const issuedCapabilities = new WeakSet<object>();
const hash = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");
function validateDesktopRuntimeManifest(
  value: unknown
): asserts value is DesktopRuntimeManifest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Desktop runtime bundle manifest is invalid");
  const record = value as Record<string, unknown>;
  const target = record.target as Record<string, unknown> | undefined;
  if (
    record.schemaVersion !== 1 ||
    record.component !== "base" ||
    typeof record.productVersion !== "string" ||
    !target ||
    typeof target !== "object" ||
    Array.isArray(target) ||
    (process.platform === "win32"
      ? target.platform !== "windows" || target.architecture !== "x64"
      : target.platform !== "macos" && target.platform !== "linux") ||
    (target.architecture !== "arm64" && target.architecture !== "x64") ||
    !Array.isArray(record.files)
  )
    throw new Error("Desktop runtime bundle manifest is invalid");
  for (const item of record.files) {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new Error("Desktop runtime bundle manifest is invalid");
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.path !== "string" ||
      typeof entry.sha256 !== "string" ||
      (entry.kind !== "file" && entry.kind !== "symlink")
    )
      throw new Error("Desktop runtime bundle manifest is invalid");
  }
}
const regularFile = (path: string): Buffer => {
  if (constants.O_NOFOLLOW === undefined)
    throw new Error("Desktop bundle no-follow access is unavailable");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!lstatSync(path).isFile())
      throw new Error("Desktop runtime bundle entry is not a regular file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
};

const isWithin = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!!rel && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
};

// The AppImage runtime sets APPIMAGE (the image file) and APPDIR (its mount).
// Only resources verified inside that mount adopt the image as their identity;
// bundle contents are still verified at the actual mounted path every time.
export function resolveDesktopInstallationPath(
  actualResources: string,
  environment: NodeJS.ProcessEnv = process.env
): string {
  const image = environment.APPIMAGE?.trim();
  const mount = environment.APPDIR?.trim();
  if (!image || !mount || !isAbsolute(image) || !isAbsolute(mount))
    return actualResources;
  let actualMount: string;
  let actualImage: string;
  try {
    actualMount = realpathSync.native(mount);
    actualImage = realpathSync.native(image);
  } catch {
    return actualResources;
  }
  if (
    !isWithin(actualMount, actualResources) ||
    !lstatSync(actualImage).isFile()
  )
    return actualResources;
  return actualImage;
}

/**
 * Resolve a persisted installation path to the resources of the running
 * installation. Directories are used as-is; an AppImage identity resolves only
 * for the AppImage this process was launched from, to its current mount.
 */
export function resolveDesktopInstallationResources(
  installationPath: string,
  environment: NodeJS.ProcessEnv = process.env
): string {
  if (!isAbsolute(installationPath))
    throw new Error("Desktop installation path is invalid");
  if (lstatSync(installationPath, { throwIfNoEntry: false })?.isDirectory())
    return installationPath;
  const mount = environment.APPDIR?.trim();
  if (!mount || !isAbsolute(mount))
    throw new Error("Desktop installation is not the running AppImage");
  const resources = resolve(realpathSync.native(mount), "resources");
  if (
    resolveDesktopInstallationPath(
      realpathSync.native(resources),
      environment
    ) !== installationPath
  )
    throw new Error("Desktop installation is not the running AppImage");
  return resources;
}

function verifyPosixFiles(runtimeRoot: string, record: DesktopRuntimeManifest) {
  const seen = new Set<string>();
  for (const entry of record.files) {
    const path = entry.path;
    const absolute = resolve(runtimeRoot, path);
    const rel = relative(runtimeRoot, absolute);
    if (
      !path ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      path.startsWith("privacy-service/") ||
      isAbsolute(path) ||
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      seen.has(path)
    ) {
      throw new Error("Desktop runtime bundle manifest path is invalid");
    }
    seen.add(path);
    const actualDigest =
      entry.kind === "file"
        ? hash(regularFile(absolute))
        : hash(readlinkSync(absolute));
    if (actualDigest !== entry.sha256) {
      throw new Error("Desktop runtime bundle file digest mismatch");
    }
    if (entry.kind === "symlink") {
      const target = realpathSync.native(absolute);
      const targetRelative = relative(runtimeRoot, target);
      if (
        targetRelative === ".." ||
        targetRelative.startsWith(`..${sep}`) ||
        isAbsolute(targetRelative)
      ) {
        throw new Error("Desktop runtime bundle symlink escaped resources");
      }
    }
  }
  const actualFiles: string[] = [];
  const collectFiles = (directory: string, prefix = ""): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory())
        collectFiles(resolve(directory, entry.name), path);
      else if (entry.isFile() || entry.isSymbolicLink()) {
        if (path !== "desktop-bundle-manifest.json") actualFiles.push(path);
      } else
        throw new Error("Desktop runtime bundle contains an unsupported entry");
    }
  };
  collectFiles(runtimeRoot);
  if (
    actualFiles.some((path) => !seen.has(path)) ||
    actualFiles.length !== seen.size
  ) {
    throw new Error("Desktop runtime bundle contains an unlisted file");
  }
}

const manifestName = "desktop-bundle-manifest.json";
export function verifyDesktopRuntimeBundle(
  resourcesPath: string,
  environment: NodeJS.ProcessEnv = process.env
): DesktopRuntimeCapability {
  const actualResources = realpathSync.native(resolve(resourcesPath));
  const runtimeRoot = resolve(actualResources, "koed-runtime");
  const windows =
    process.platform === "win32"
      ? installedWindowsReader(actualResources)
      : undefined;
  let manifestBytes: Buffer;
  if (windows) {
    const { binding, manifestSha256 } = windows;
    const root = binding.openRoot(runtimeRoot);
    try {
      manifestBytes = binding.readChild(root, manifestName, 64 * 1024 * 1024);
    } finally {
      binding.close(root);
    }
    if (hash(manifestBytes) !== manifestSha256)
      throw new Error("Windows Desktop manifest digest mismatch.");
  } else {
    manifestBytes = regularFile(resolve(runtimeRoot, manifestName));
  }
  const record: unknown = JSON.parse(manifestBytes.toString("utf8"));
  validateDesktopRuntimeManifest(record);
  if (windows) {
    if (
      record.productVersion !== windows.version ||
      record.files.length === 0 ||
      record.files.some(
        ({ kind, path }) =>
          kind !== "file" || /^privacy-service(\/|$)/i.test(path)
      )
    )
      throw new Error("Invalid Windows Desktop bundle contents.");
    // Recheck the manifest alongside the payload when the walk reopens the root.
    verifyWindowsComponentTree({
      binding: windows.binding,
      root: runtimeRoot,
      manifest: {
        target: record.target,
        requiredFiles: [],
        files: [
          ...record.files,
          { path: manifestName, sha256: windows.manifestSha256 }
        ]
      }
    });
  } else {
    verifyPosixFiles(runtimeRoot, record);
  }
  const verifiedManifest = Object.freeze({
    ...record,
    target: Object.freeze({ ...record.target }),
    files: Object.freeze(
      record.files.map((entry) => Object.freeze({ ...entry }))
    )
  });
  const capability = Object.freeze({
    resourcesPath: actualResources,
    installationPath: windows
      ? actualResources
      : resolveDesktopInstallationPath(actualResources, environment),
    productVersion: record.productVersion,
    bundleDigest: hash(canonicalJson(record)),
    manifest: verifiedManifest,
    target: verifiedManifest.target
  });
  issuedCapabilities.add(capability);
  return capability;
}

export function validateDesktopRuntimeCapability(
  capability: unknown
): capability is DesktopRuntimeCapability {
  return (
    typeof capability === "object" &&
    capability !== null &&
    issuedCapabilities.has(capability)
  );
}

export function deriveDesktopRuntimeOwner(
  koedHome: string,
  stableInstallationIdentity: string
): RuntimeOwner {
  return {
    kind: "desktop",
    installationId: hash(
      `${resolve(koedHome)}\n${resolve(stableInstallationIdentity)}`
    ).slice(0, 32)
  };
}

export function resolveDesktopRuntimeOwner(
  capability: unknown,
  koedHome: string
): RuntimeOwner {
  if (!validateDesktopRuntimeCapability(capability)) {
    throw new Error("validated private Desktop runtime capability is required");
  }
  return deriveDesktopRuntimeOwner(koedHome, capability.installationPath);
}

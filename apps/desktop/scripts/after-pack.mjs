import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync
} from "node:fs";
import { spawnSync } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import {
  assertNoClaudeAgentSdkPlatformRuntimes,
  removeClaudeAgentSdkPlatformRuntimes
} from "../../../scripts/provider-runtime-package-policy.mjs";
import { assertNoPrivacyPayload } from "./privacy-payload-inventory.mjs";
import { verifyPackagedAccountConfig } from "./verify-packaged-account-config.mjs";
import { verifyWindowsDesktopBase } from "../../../scripts/native-runtime/windows-desktop-base.mjs";
import { verifyWindowsDesktopBuild } from "./windows-desktop-build.mjs";

/**
 * Electron's prebuilt macOS binary is ad-hoc signed without a sealed resource
 * manifest. When publishing an intentionally unsigned artifact, replace that
 * incomplete signature after electron-builder has copied every app resource.
 *
 * Production builds must use a Developer ID signature and notarization instead;
 * this hook is intentionally opt-in for internal artifacts only.
 */
const signAdHoc = (path, options = []) => {
  const result = spawnSync(
    "codesign",
    ["--force", ...options, "--sign", "-", path],
    {
      stdio: "inherit"
    }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Ad-hoc signing ${path} failed with ${result.status}.`);
  }
};

const nestedCodeBundles = (directory) => {
  const bundles = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const entryPath = join(directory, entry.name);
    if (entry.name.endsWith(".app") || entry.name.endsWith(".framework")) {
      bundles.push(entryPath);
      continue;
    }
    bundles.push(...nestedCodeBundles(entryPath));
  }
  return bundles;
};

export const normalizePackagedSymlinks = (directory) => {
  let removed = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    const stat = lstatSync(entryPath);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(entryPath);
      if (isAbsolute(target)) {
        throw new Error(
          `Packaged app contains an absolute symlink ${entryPath} -> ${target}. Native runtime copies must preserve relative symlink targets.`
        );
      } else if (!existsSync(entryPath)) {
        // pnpm deploy can retain workspace self-links whose targets are
        // outside the packaged app. They cannot work at runtime or be sealed.
        rmSync(entryPath);
        removed += 1;
      }
      continue;
    }
    if (stat.isDirectory()) {
      removed += normalizePackagedSymlinks(entryPath);
    }
  }
  return removed;
};

export const packagedResourcesRoot = (context) =>
  context.electronPlatformName === "darwin"
    ? join(
        context.appOutDir,
        `${context.packager.appInfo.productFilename}.app`,
        "Contents",
        "Resources"
      )
    : join(context.appOutDir, "resources");

// Reuse the post-copy hashes from the complete Desktop inventory. This
// compares builder output with staging, not a runtime authorization check.
export function checkWindowsDesktopCopy(
  inventory,
  stagedManifest,
  packagedManifest
) {
  if (!stagedManifest.equals(packagedManifest))
    throw new Error(
      "Windows Desktop bundle manifest changed during packaging."
    );
  const manifest = JSON.parse(stagedManifest.toString("utf8"));
  if (
    manifest.target?.platform !== "windows" ||
    manifest.target?.architecture !== "x64" ||
    manifest.component !== "base" ||
    manifest.schemaVersion !== 1 ||
    !Array.isArray(manifest.files)
  )
    throw new Error("Expected a Windows x64 Desktop Base manifest.");
  const prefix = "resources/koed-runtime/";
  const files = new Map();
  for (const file of inventory.files) {
    if (file.location === "asar" && /\.(exe|dll|node|pdb)$/i.test(file.path))
      throw new Error(`Unexpected Windows binary in ASAR: ${file.path}`);
    if (file.location !== "filesystem" || !file.path.startsWith(prefix))
      continue;
    const name = file.path.slice(prefix.length);
    if (name !== "desktop-bundle-manifest.json") files.set(name, file.sha256);
  }
  for (const entry of manifest.files) {
    if (
      entry.kind !== "file" ||
      !files.has(entry.path) ||
      files.get(entry.path) !== entry.sha256
    )
      throw new Error(`Windows Desktop runtime copy mismatch: ${entry.path}`);
    files.delete(entry.path);
  }
  if (files.size || inventory.links.some((path) => path.startsWith(prefix)))
    throw new Error("Unexpected Windows Desktop runtime entries.");
}

export default async function afterPack(context) {
  const resourcesRoot = packagedResourcesRoot(context);
  const unsignedWindows = context.electronPlatformName === "win32";
  if (unsignedWindows || process.env.KOED_ACCOUNT_RELEASE === "true") {
    verifyPackagedAccountConfig(join(resourcesRoot, "app.asar"), {
      appDirectory: context.packager.projectDir,
      unsignedWindows
    });
  }
  const runtimeRoot = join(resourcesRoot, "koed-runtime");
  if (!existsSync(runtimeRoot)) {
    throw new Error(`Expected packaged Koed runtime at ${runtimeRoot}.`);
  }
  const providerRuntimes = removeClaudeAgentSdkPlatformRuntimes(runtimeRoot);
  if (providerRuntimes.length > 0) {
    console.log(
      `Removed ${providerRuntimes.length} verified Claude Agent SDK platform runtime package(s) from ${runtimeRoot}.`
    );
  }

  await verifyDesktopPayload(context);
  if (context.electronPlatformName !== "darwin") return;

  await finishMacPackage(context);
}

export async function verifyDesktopPayload(context) {
  const resourcesRoot = packagedResourcesRoot(context);
  const runtimeRoot = join(resourcesRoot, "koed-runtime");
  assertNoClaudeAgentSdkPlatformRuntimes(runtimeRoot);
  const exclusions = JSON.parse(
    readFileSync(join(runtimeRoot, "desktop-privacy-exclusions.json"), "utf8")
  );
  if (
    exclusions.schemaVersion !== 1 ||
    !Array.isArray(exclusions.packages) ||
    exclusions.packages.some((name) => typeof name !== "string")
  )
    throw new Error("Desktop Privacy ownership inventory is invalid.");
  const inventory = assertNoPrivacyPayload(
    context.electronPlatformName === "darwin"
      ? join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`
        )
      : context.appOutDir,
    exclusions.packages
  );

  if (context.electronPlatformName === "win32") {
    checkWindowsDesktopCopy(
      inventory,
      readFileSync(
        join(
          context.packager.projectDir,
          ".koed-runtime",
          "desktop-bundle-manifest.json"
        )
      ),
      readFileSync(join(runtimeRoot, "desktop-bundle-manifest.json"))
    );
    const base = verifyWindowsDesktopBase(runtimeRoot, { packaged: true });
    verifyWindowsDesktopBuild(resourcesRoot, context.packager.projectDir);
    const { verifyWindowsDesktopCatalog } =
      await import("./windows-desktop-components.mjs");
    verifyWindowsDesktopCatalog(context.packager.projectDir, resourcesRoot);
    return base;
  }
}

async function finishMacPackage(context) {
  const appPath = join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`
  );
  if (!existsSync(appPath)) {
    throw new Error(`Expected packaged macOS app at ${appPath}.`);
  }

  const removed = normalizePackagedSymlinks(appPath);
  if (removed > 0) {
    console.log(`Removed ${removed} dangling symlink(s) from ${appPath}.`);
  }

  // Release builds embed the component catalog in app.asar. Check it before
  // signing and notarization so a bad package fails in minutes, not hours.
  const catalogPath = process.env.KOED_COMPONENT_MANIFEST_CATALOG;
  if (catalogPath) {
    const { version } = JSON.parse(
      readFileSync(
        resolve(
          import.meta.dirname,
          "../../../packages/koed-server/package.json"
        ),
        "utf8"
      )
    );
    const { verifyPackagedDesktopCatalog } =
      await import("./verify-packaged-component-catalog.mjs");
    verifyPackagedDesktopCatalog({ appPath, catalogPath, version });
  }

  if (process.env.KOED_ADHOC_SIGN_MACOS_APP !== "true") return;

  // Sign Electron's nested app/framework bundles before sealing the completed
  // outer bundle. Do not use --deep on the outer bundle: it would re-sign the
  // native runtime dylibs after they have been included in the resource seal.
  for (const bundle of nestedCodeBundles(
    join(appPath, "Contents", "Frameworks")
  )) {
    signAdHoc(bundle, ["--deep"]);
  }
  signAdHoc(appPath);
}

#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stageRuntimeComponents } from "./component-assembly.mjs";
import { resolveElectronExecutable } from "./electron-executable.mjs";
import { buildComponentReleaseSet } from "./component-release-lib.mjs";
import { parse } from "yaml";
import {
  assertElectronVersionMatchesLock,
  componentRuntimeDeclarations
} from "./koed-component-runtime-policy.mjs";
import { platformKey, readPackageVersion } from "./koed-server-package-lib.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const parseArgs = (args) => {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--") continue;
    if (value === "--version") options.version = args[++index];
    else if (value === "--platform") options.platform = args[++index];
    else if (value === "--arch") options.architecture = args[++index];
    else if (value === "--out-dir") options.outDir = args[++index];
    else if (value !== "--json") throw new Error(`Unknown option: ${value}`);
  }
  options.version ??= readPackageVersion(
    repoRoot,
    "packages/koed-server/package.json"
  );
  options.platform ??= platformKey();
  options.architecture ??= process.arch;
  options.outDir ??= resolve(
    repoRoot,
    "dist",
    "koed-components",
    `${options.platform}-${options.architecture}`
  );
  return options;
};

export const componentBuildRuntimes = ({
  platform,
  architecture,
  unsignedWindowsDesktop = false
}) => {
  if (Number(process.versions.node.split(".")[0]) !== 24)
    throw new Error("Component releases must be built with Node.js 24.");
  if (
    unsignedWindowsDesktop &&
    (platform !== "windows" ||
      architecture !== "x64" ||
      process.platform !== "win32" ||
      process.arch !== "x64")
  )
    throw new Error("Unsigned component staging requires native Windows x64.");
  let electronIdentity;
  if (
    unsignedWindowsDesktop ||
    (platform === "macos" &&
      architecture === "arm64" &&
      process.platform === "darwin" &&
      process.arch === "arm64")
  ) {
    const lock = parse(
      readFileSync(resolve(repoRoot, "pnpm-lock.yaml"), "utf8")
    );
    const installedElectron = JSON.parse(
      readFileSync(
        resolve(repoRoot, "apps/desktop/node_modules/electron/package.json"),
        "utf8"
      )
    );
    assertElectronVersionMatchesLock({
      lockVersion:
        lock.importers?.["apps/desktop"]?.devDependencies?.electron?.version,
      installedVersion: installedElectron.version
    });
    const electronPath = resolveElectronExecutable(repoRoot);
    const measured = spawnSync(
      electronPath,
      [
        "-p",
        "JSON.stringify({electron:process.versions.electron,node:process.versions.node,modules:process.versions.modules,napi:process.versions.napi,platform:process.platform,arch:process.arch})"
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
      }
    );
    if (measured.error) throw measured.error;
    if (measured.status !== 0)
      throw new Error(
        `Unable to measure the installed Electron runtime: ${measured.stderr}`
      );
    const identity = JSON.parse(measured.stdout.trim());
    if (
      identity.platform !== process.platform ||
      identity.arch !== process.arch
    )
      throw new Error(
        "Installed Electron does not match the component build host."
      );
    electronIdentity = {
      version: identity.electron,
      nodeVersion: identity.node,
      modulesAbi: identity.modules,
      napiVersion: Number(identity.napi)
    };
  }
  return componentRuntimeDeclarations({ electronIdentity });
};

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  const runtimes = componentBuildRuntimes(options);
  const componentsRoot = resolve(options.outDir, "components");
  const staged = await stageRuntimeComponents({
    repoRoot,
    outputDir: componentsRoot,
    platform: options.platform,
    architecture: options.architecture
  });
  const result = buildComponentReleaseSet({
    componentsRoot,
    outDir: options.outDir,
    version: options.version,
    privacyCpuRoot: staged.privacyCpuRoot,
    target: {
      platform: options.platform,
      architecture: options.architecture,
      ...(options.platform === "linux"
        ? { libc: { family: "glibc", minimumVersion: "2.35" } }
        : {})
    },
    runtimes,
    requiredFiles: {
      base: staged.baseRequired,
      privacy: staged.privacyRequired,
      ...(staged.privacyCpuRequired
        ? { "privacy-cpu": staged.privacyCpuRequired }
        : {})
    }
  });
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });

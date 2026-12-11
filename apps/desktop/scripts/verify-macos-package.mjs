#!/usr/bin/env node
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyCandidateBackgroundAgent } from "./candidate-background-agent.mjs";

function commandRunner(runCommand) {
  return (command, args) => {
    const result = runCommand(command, args, { encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `${command} ${args.join(" ")} failed with ${result.status}.`
      );
    }
    return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  };
}

function verifyApp(appPath, expectedVersion, expectedTeamId, run) {
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=4", appPath]);
  const bundleVersion = run("/usr/libexec/PlistBuddy", [
    "-c",
    "Print :CFBundleShortVersionString",
    resolve(appPath, "Contents/Info.plist")
  ]).trim();
  const rendererVersion = JSON.parse(
    readFileSync(
      resolve(appPath, "Contents/Resources/app-dist/koed-release-version.json"),
      "utf8"
    )
  ).version;
  if (
    bundleVersion !== expectedVersion ||
    rendererVersion !== expectedVersion
  ) {
    throw new Error(
      `Packaged Desktop version mismatch: expected ${expectedVersion}, bundle ${bundleVersion}, renderer ${String(rendererVersion)}.`
    );
  }
  if (!expectedTeamId) return;
  const details = run("codesign", ["-dv", "--verbose=4", appPath]);
  if (!/^Authority=Developer ID Application: .+$/m.test(details)) {
    throw new Error(
      "Packaged Desktop requires Developer ID Application authority."
    );
  }
  const team = details.match(/^TeamIdentifier=(.+)$/m)?.[1];
  if (team !== expectedTeamId)
    throw new Error("Packaged Desktop signing team mismatch.");
  run("spctl", ["--assess", "--type", "execute", "--verbose=4", appPath]);
  run("xcrun", ["stapler", "validate", appPath]);
}

export function verifyMacosPackage({
  appPath,
  dmgPath,
  zipPath,
  expectedVersion,
  expectedTeamId,
  candidateBackgroundAgent,
  runCommand = spawnSync
}) {
  const run = commandRunner(runCommand);
  const verifyCopy = (path) => {
    verifyApp(path, expectedVersion, expectedTeamId, run);
    if (candidateBackgroundAgent !== undefined)
      verifyCandidateBackgroundAgent(path, candidateBackgroundAgent);
  };
  verifyCopy(resolve(appPath));
  if (zipPath) {
    // Check the bytes that the in-app updater will actually receive.
    const extracted = mkdtempSync(join(tmpdir(), "koed-release-zip-"));
    try {
      run("/usr/bin/ditto", ["-x", "-k", resolve(zipPath), extracted]);
      const bundles = readdirSync(extracted, { withFileTypes: true }).filter(
        (entry) => entry.name.endsWith(".app")
      );
      if (
        bundles.length !== 1 ||
        !bundles[0].isDirectory() ||
        bundles[0].name !== "Koed.app"
      )
        throw new Error("Expected one Koed.app in the update ZIP.");
      const bundle = join(extracted, "Koed.app");
      const id = run("/usr/libexec/PlistBuddy", [
        "-c",
        "Print :CFBundleIdentifier",
        join(bundle, "Contents/Info.plist")
      ]).trim();
      if (id !== "ai.koed.desktop")
        throw new Error("Unexpected bundle identifier in the update ZIP.");
      verifyCopy(bundle);
    } finally {
      rmSync(extracted, { recursive: true, force: true });
    }
  }
  if (!dmgPath) return;
  const mountPath = mkdtempSync(join(tmpdir(), "koed-desktop-dmg-"));
  let mounted = false;
  try {
    run("hdiutil", [
      "attach",
      "-nobrowse",
      "-readonly",
      "-mountpoint",
      mountPath,
      resolve(dmgPath)
    ]);
    mounted = true;
    const apps = readdirSync(mountPath).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1)
      throw new Error(`Expected one .app bundle in ${basename(dmgPath)}.`);
    verifyCopy(join(mountPath, apps[0]));
  } finally {
    // Never recursively delete a mount point while the image is still mounted.
    if (mounted) run("hdiutil", ["detach", mountPath]);
    rmSync(mountPath, { force: true, recursive: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  const valueFor = (name) => {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };
  const appPath = valueFor("--app");
  if (!appPath || args.includes("--help") || args.includes("-h")) {
    console.error(
      "Usage: verify-macos-package.mjs --app <path-to-app> [--dmg <path-to-dmg>] [--zip <path-to-zip>] [--expected-version <version>] [--expected-team-id <id>]"
    );
    process.exitCode = appPath ? 0 : 2;
    return;
  }
  verifyMacosPackage({
    appPath,
    dmgPath: valueFor("--dmg"),
    zipPath: valueFor("--zip"),
    expectedVersion:
      valueFor("--expected-version") ??
      JSON.parse(
        readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8")
      ).version,
    expectedTeamId: valueFor("--expected-team-id")
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

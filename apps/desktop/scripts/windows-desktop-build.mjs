import { extractFile, uncache } from "@electron/asar";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  desktopPreloads,
  verifyPreloadBundle
} from "./verify-preload-bundle.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifest = "desktop-bundle-manifest.json";
const reader = "desktop-bundle.node";
const heldRoot = "held-root.node";
const dpapi = "dpapi.node";
const captureHook = "koed-capture-hook.exe";
const cliLauncher = "bin/koed.exe";
const metadata = "windows-desktop-build.json";
const inputs = join(
  import.meta.dirname,
  "../../../scripts/windows-native-addon"
);

function readNativeFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size === 0 || stat.size > 4 * 1024 * 1024)
    throw new Error("Invalid Windows Desktop native file.");
  return readFileSync(path);
}

// Development builds only. All build records must come from trusted local
// compiler runs. Their checksums detect mismatched inputs, not publisher identity.
export function prepareWindowsDesktopBuild(app, electronVersion) {
  const root = join(app, "../../scratch/windows-native");
  const build = JSON.parse(readFileSync(join(root, "build.json"), "utf8"));
  const pins = JSON.parse(
    readFileSync(join(inputs, "build-inputs.json"), "utf8")
  );
  if (
    build.target !== "win32-x64" ||
    build.electronVersion !== electronVersion ||
    electronVersion !== pins.electronVersion
  )
    throw new Error("Expected a matching local Windows Electron build.");
  for (const source of [
    "desktop-bundle",
    "held-root",
    "dpapi",
    "electron-delay-hook",
    "desktop-launcher"
  ]) {
    if (
      build.sources[source] !==
      sha256(readFileSync(join(inputs, source + ".cc")))
    )
      throw new Error(
        "Windows Desktop native source changed. Rebuild before packaging."
      );
  }
  function verified(name) {
    const bytes = readNativeFile(join(root, name));
    if (sha256(bytes) !== build.files[name])
      throw new Error("Windows Desktop native file digest mismatch.");
    return bytes;
  }
  const readerBytes = verified("electron/" + reader);
  const heldRootBytes = verified("electron/" + heldRoot);
  const dpapiBytes = verified("electron/" + dpapi);
  const hookBytes = verified("launchers/" + captureHook);
  const cliBytes = verified("launchers/koed.exe");
  const directory = join(app, ".windows-native");
  mkdirSync(join(directory, "bin"), { recursive: true });
  writeFileSync(join(directory, reader), readerBytes);
  writeFileSync(join(directory, heldRoot), heldRootBytes);
  writeFileSync(join(directory, dpapi), dpapiBytes);
  writeFileSync(join(directory, captureHook), hookBytes);
  writeFileSync(join(directory, cliLauncher), cliBytes);
  writeFileSync(
    join(directory, metadata),
    JSON.stringify({
      schemaVersion: 1,
      electronVersion,
      readerSha256: sha256(readerBytes),
      heldRootSha256: sha256(heldRootBytes),
      dpapiSha256: sha256(dpapiBytes),
      captureHookSha256: sha256(hookBytes),
      cliLauncherSha256: sha256(cliBytes),
      manifestSha256: sha256(readFileSync(join(app, ".koed-runtime", manifest)))
    })
  );
}

export function verifyWindowsDesktopBuild(resources, app) {
  const archive = join(resources, "app.asar");
  uncache(archive);
  for (const bundle of desktopPreloads)
    verifyPreloadBundle(
      bundle,
      extractFile(archive, join("dist-electron", bundle)).toString("utf8")
    );
  const record = extractFile(archive, metadata);
  const pins = JSON.parse(record.toString("utf8"));
  const native = join(resources, "windows-native");
  if (
    !record.equals(readFileSync(join(app, ".windows-native", metadata))) ||
    pins.readerSha256 !== sha256(readNativeFile(join(native, reader))) ||
    pins.heldRootSha256 !== sha256(readNativeFile(join(native, heldRoot))) ||
    pins.dpapiSha256 !== sha256(readNativeFile(join(native, dpapi))) ||
    pins.captureHookSha256 !==
      sha256(readNativeFile(join(native, captureHook))) ||
    pins.cliLauncherSha256 !==
      sha256(readNativeFile(join(native, cliLauncher))) ||
    pins.manifestSha256 !==
      sha256(readFileSync(join(resources, "koed-runtime", manifest)))
  )
    throw new Error("Packaged Windows Desktop build identity mismatch.");
}

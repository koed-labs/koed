import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { extractFile } from "@electron/asar";
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";
import { join, resolve } from "node:path";
import process from "node:process";
import { verifyDesktopPayload } from "./after-pack.mjs";
import { verifyPackagedAccountConfig } from "./verify-packaged-account-config.mjs";

// --prepackaged skips the normal packaging hooks. Check the exact directory
// being packaged, including both engines required by first-run setup.
assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
const projectDir = resolve(import.meta.dirname, "..");
// electron-builder reuses archives by directory mtime, which does not
// reflect changes to nested files after an interrupted installer build.
assert(
  !readdirSync(join(projectDir, "release")).some((file) =>
    file.toLowerCase().endsWith("-x64.nsis.7z")
  ),
  "Inspect and move the previous NSIS intermediate archive out of release before rebuilding."
);
const appOutDir = join(projectDir, "release", "win-unpacked");
const resources = join(appOutDir, "resources");
// Both console launchers run their packaged JavaScript through Koed.exe.
const wire = await getCurrentFuseWire(join(appOutDir, "Koed.exe"));
assert.equal(wire.version, "1");
assert.equal(
  wire[FuseV1Options.RunAsNode],
  "1".charCodeAt(0),
  "The Windows CLI and Capture Hook require Electron's RunAsNode mode."
);
for (const script of ["windows-path.ps1", "windows-registry.ps1"]) {
  assert(
    extractFile(join(resources, "app.asar"), join("build", script)).equals(
      readFileSync(join(projectDir, "build", script))
    ),
    "Rebuild Windows Desktop before packaging updated PATH scripts."
  );
}
verifyPackagedAccountConfig(join(resources, "app.asar"), {
  unsignedWindows: true
});
const base = await verifyDesktopPayload({
  electronPlatformName: "win32",
  appOutDir,
  packager: { projectDir }
});
assert.deepEqual(
  base.engines,
  ["postgres", "llama.cpp"],
  "The local Windows installer requires the bundled CPU engines."
);

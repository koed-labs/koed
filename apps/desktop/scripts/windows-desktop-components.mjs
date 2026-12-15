import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { verifyComponentManifestPin } from "../../../packages/koed-server/dist/component-verification.js";
import { buildComponentReleaseSet } from "../../../scripts/component-release-lib.mjs";
import {
  windowsDesktopComponentIdentities,
  writeComponentManifestCatalog
} from "../../../scripts/component-manifest-catalog.mjs";
import { embedComponentManifestCatalog } from "../../../scripts/embed-component-manifest-catalog.mjs";
import { readPackageVersion } from "../../../scripts/koed-server-package-lib.mjs";
import { verifyPackagedAsarCatalog } from "./verify-packaged-component-catalog.mjs";

const catalogPath = (app) =>
  resolve(app, ".windows-native/component-manifest-hashes.json");

const productVersion = (app) => {
  const version = readPackageVersion(app, "package.json");
  if (
    version !==
    readPackageVersion(app, "node_modules/@koed-labs/server/package.json")
  )
    throw new Error("Windows Desktop and Server versions must match.");
  return version;
};

export function freezeWindowsDesktopComponents(app, staged, runtimes) {
  const version = productVersion(app);
  const release = resolve(app, "release");
  mkdirSync(release, { recursive: true });
  const outDir = mkdtempSync(resolve(release, "windows-components-"));
  const { components } = buildComponentReleaseSet({
    componentsRoot: resolve(staged.baseRoot, ".."),
    outDir,
    version,
    target: { platform: "windows", architecture: "x64" },
    runtimes,
    requiredFiles: {
      base: staged.baseRequired,
      privacy: staged.privacyRequired
    }
  });
  const outputPath = resolve(outDir, "component-manifest-hashes.json");
  const manifestCatalog = writeComponentManifestCatalog({
    manifestsDir: outDir,
    outputPath,
    version,
    required: windowsDesktopComponentIdentities
  });
  for (const { component, target } of windowsDesktopComponentIdentities) {
    const asset = components[component];
    const manifest = verifyComponentManifestPin({
      manifestBytes: readFileSync(resolve(outDir, asset.manifest)),
      manifestCatalog,
      expectedComponent: component,
      expectedVersion: version,
      target
    });
    if (manifest.archive.sha256 !== asset.archiveSha256)
      throw new Error(`Windows component archive changed: ${asset.archive}`);
  }
  mkdirSync(resolve(app, ".windows-native"), { recursive: true });
  copyFileSync(outputPath, catalogPath(app));
  return outDir;
}

// electron-builder reads the workspace dependency directly. Keep the local
// pins scoped to that synchronous build, including when the builder fails.
export function withWindowsDesktopCatalog(app, build) {
  const outputPath = resolve(
    app,
    "node_modules/@koed-labs/server/dist/component-manifest-catalog-data.js"
  );
  const original = readFileSync(outputPath);
  try {
    embedComponentManifestCatalog({
      catalogPath: catalogPath(app),
      outputPath,
      version: productVersion(app),
      unsignedWindowsDesktop: true
    });
    return build();
  } finally {
    writeFileSync(outputPath, original);
  }
}

export function verifyWindowsDesktopCatalog(app, resources) {
  return verifyPackagedAsarCatalog({
    asarPath: resolve(resources, "app.asar"),
    catalogPath: catalogPath(app),
    version: productVersion(app),
    unsignedWindowsDesktop: true
  });
}

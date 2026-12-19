import { extractFile, statFile, uncache } from "@electron/asar";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { verifyPackagedControlPlaneCatalog } from "../../../scripts/verify-packaged-control-plane-catalog.mjs";
import {
  readProductionNativeCatalog,
  verifyPackagedNativeCatalog
} from "../../../scripts/native-runtime-pins.mjs";
import {
  assertPackagedCatalogConsumer,
  assertPackagedNativeCatalogConsumer
} from "../../../scripts/static-catalog-binding.mjs";

export const verifyPackagedAsarCatalog = ({
  asarPath,
  catalogPath,
  version,
  // Build checks use the release checkout. Promotion supplies the independently
  // verified CLI catalog, never the promoting checkout or the candidate ASAR.
  nativeCatalog = readProductionNativeCatalog()
}) => {
  const scratch = resolve(import.meta.dirname, "../../../scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(resolve(scratch, "desktop-catalog-inspection-"));
  try {
    uncache(asarPath);
    const prefix = "node_modules/@koed-labs/server/dist/";
    const readModule = (name) => {
      const path = prefix + name;
      const file = statFile(asarPath, path, false);
      if (file.unpacked || file.size > 64 * 1024 * 1024)
        throw new Error(
          `Expected a bounded, packed Desktop module at ${path}.`
        );
      return extractFile(asarPath, path, false);
    };
    assertPackagedCatalogConsumer(
      readModule("component-store.js").toString("utf8")
    );
    if (nativeCatalog?.schemaVersion === 2) {
      assertPackagedNativeCatalogConsumer(
        readModule("native-runtime-catalog.js").toString("utf8")
      );
      const modulePath = resolve(root, "native-runtime-catalog-data.mjs");
      writeFileSync(modulePath, readModule("native-runtime-catalog-data.mjs"));
      verifyPackagedNativeCatalog({ modulePath, expected: nativeCatalog });
    }
    writeFileSync(
      resolve(root, "component-manifest-catalog-data.js"),
      readModule("component-manifest-catalog-data.js")
    );
    writeFileSync(resolve(root, "package.json"), '{"type":"module"}\n');
    return verifyPackagedControlPlaneCatalog({
      modulePath: resolve(root, "component-manifest-catalog-data.js"),
      catalogPath,
      version
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

export const verifyPackagedDesktopCatalog = ({ appPath, ...options }) =>
  verifyPackagedAsarCatalog({
    ...options,
    asarPath: resolve(appPath, "Contents/Resources/app.asar")
  });

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [appPath, catalogPath, version, ...extra] = process.argv.slice(2);
  if (!appPath || !catalogPath || !version || extra.length)
    throw new Error(
      "Usage: node apps/desktop/scripts/verify-packaged-component-catalog.mjs <app-path> <catalog> <version>"
    );
  verifyPackagedDesktopCatalog({ appPath, catalogPath, version });
}

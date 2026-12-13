import assert from "node:assert/strict";
import { createPackage } from "@electron/asar";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { requiredComponentIdentities } from "../../../scripts/component-manifest-catalog.mjs";
import afterPack from "./after-pack.mjs";
import {
  verifyPackagedDesktopCatalog,
  verifyPackagedAsarCatalog
} from "./verify-packaged-component-catalog.mjs";
import { createAsarFixture } from "../../../scripts/test-utils/create-asar-fixture.mjs";
import { validateReleaseManifestCatalog } from "../../../scripts/embed-component-manifest-catalog.mjs";
import {
  componentRuntimeDeclarations,
  validatedElectronRuntime
} from "../../../scripts/koed-component-runtime-policy.mjs";
import {
  freezeWindowsDesktopComponents,
  verifyWindowsDesktopCatalog,
  withWindowsDesktopCatalog
} from "./windows-desktop-components.mjs";

test("unsigned Desktop pins both frozen Windows components only in its own control plane", async (t) => {
  const scratch = resolve(import.meta.dirname, "../../../scratch");
  mkdirSync(scratch, { recursive: true });
  const app = mkdtempSync(resolve(scratch, "desktop-windows-catalog-"));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const server = "node_modules/@koed-labs/server";
  const dist = resolve(app, server, "dist");
  const module = resolve(dist, "component-manifest-catalog-data.js");
  mkdirSync(dist, { recursive: true });
  const version = "1.2.3";
  for (const directory of [app, resolve(app, server)])
    writeFileSync(
      resolve(directory, "package.json"),
      JSON.stringify({ version })
    );
  const original = "export const productionComponentManifestCatalog = null;\n";
  writeFileSync(module, original);
  const baseRoot = resolve(app, "components/base");
  for (const component of ["base", "privacy"]) {
    const dir = resolve(app, "components", component);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, "index.js"), component);
  }
  const out = freezeWindowsDesktopComponents(
    app,
    { baseRoot, baseRequired: ["index.js"], privacyRequired: ["index.js"] },
    componentRuntimeDeclarations({ electronIdentity: validatedElectronRuntime })
  );
  const source = resolve(app, "asar-source");
  const target = resolve(source, server, "dist");
  mkdirSync(target, { recursive: true });
  copyFileSync(
    resolve(
      import.meta.dirname,
      "../../../packages/koed-server/dist/component-store.js"
    ),
    resolve(target, "component-store.js")
  );
  withWindowsDesktopCatalog(app, () =>
    copyFileSync(module, resolve(target, "component-manifest-catalog-data.js"))
  );
  await createAsarFixture(createPackage, source, resolve(app, "app.asar"));
  const actual = verifyWindowsDesktopCatalog(app, app);
  const expected = JSON.parse(
    readFileSync(resolve(out, "component-manifest-hashes.json"), "utf8")
  );
  assert.deepEqual(actual, expected);
  assert.deepEqual(
    actual.entries.map(({ component, target, variant }) => [
      component,
      target.platform,
      target.architecture,
      variant
    ]),
    [
      ["base", "windows", "x64", undefined],
      ["privacy", "windows", "x64", undefined]
    ]
  );
  assert.throws(
    () => validateReleaseManifestCatalog(actual, version),
    /incomplete|unexpected/
  );
  assert.throws(
    () =>
      withWindowsDesktopCatalog(app, () => {
        throw new Error("builder failure");
      }),
    /builder failure/
  );
  assert.equal(readFileSync(module, "utf8"), original);
});

test("Desktop inspects trusted asar catalog, not catalog-less runtime copy", async () => {
  const scratch = resolve(import.meta.dirname, "../../../scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(resolve(scratch, "desktop-catalog-test-"));
  try {
    const source = resolve(root, "asar-source");
    const dist = resolve(source, "node_modules/@koed-labs/server/dist");
    mkdirSync(dist, { recursive: true });
    const catalog = {
      schemaVersion: 2,
      productVersion: "1.2.3",
      entries: requiredComponentIdentities.map((identity) => ({
        ...identity,
        manifestSha256: "a".repeat(64)
      }))
    };
    const catalogPath = resolve(root, "expected.json");
    writeFileSync(catalogPath, JSON.stringify(catalog));
    copyFileSync(
      resolve(
        import.meta.dirname,
        "../../../packages/koed-server/dist/component-manifest-catalog.js"
      ),
      resolve(dist, "component-manifest-catalog.js")
    );
    writeFileSync(
      resolve(dist, "component-manifest-catalog-data.js"),
      `import { validateManifestCatalog } from './component-manifest-catalog.js'; export const productionComponentManifestCatalog = validateManifestCatalog(${JSON.stringify(catalog)});`
    );
    const consumer =
      'import { productionComponentManifestCatalog } from "./component-manifest-catalog-data.js"; import { validateManifestCatalog } from "./component-manifest-catalog.js"; export const verify = () => validateManifestCatalog(productionComponentManifestCatalog);';
    writeFileSync(resolve(dist, "component-store.js"), consumer);
    const appPath = resolve(root, "Fixture.app");
    const resources = resolve(appPath, "Contents/Resources");
    mkdirSync(resources, { recursive: true });
    await createAsarFixture(
      createPackage,
      source,
      resolve(resources, "app.asar")
    );
    verifyPackagedDesktopCatalog({ appPath, catalogPath, version: "1.2.3" });
    verifyPackagedAsarCatalog({
      asarPath: resolve(resources, "app.asar"),
      catalogPath,
      version: "1.2.3"
    });
    for (const decoy of [
      '// "./component-manifest-catalog-data.js"\nexport const store = null;',
      'import { productionComponentManifestCatalog } from "./component-manifest-catalog-data.js"; export const store = null;'
    ]) {
      writeFileSync(resolve(dist, "component-store.js"), decoy);
      await createAsarFixture(
        createPackage,
        source,
        resolve(resources, "app.asar")
      );
      assert.throws(
        () =>
          verifyPackagedDesktopCatalog({
            appPath,
            catalogPath,
            version: "1.2.3"
          }),
        /does not validate imported catalog/i
      );
    }
    writeFileSync(resolve(dist, "component-store.js"), consumer);
    writeFileSync(
      resolve(dist, "component-manifest-catalog-data.js"),
      "export const productionComponentManifestCatalog = undefined;"
    );
    await createAsarFixture(
      createPackage,
      source,
      resolve(resources, "app.asar")
    );
    assert.throws(
      () =>
        verifyPackagedDesktopCatalog({
          appPath,
          catalogPath,
          version: "1.2.3"
        }),
      /catalog/i
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("afterPack rejects a catalog-less release asar before signing", async () => {
  const scratch = resolve(import.meta.dirname, "../../../scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(resolve(scratch, "desktop-after-pack-catalog-"));
  const previous = process.env.KOED_COMPONENT_MANIFEST_CATALOG;
  try {
    const { version } = JSON.parse(
      readFileSync(
        resolve(
          import.meta.dirname,
          "../../../packages/koed-server/package.json"
        ),
        "utf8"
      )
    );
    const catalogPath = resolve(root, "expected.json");
    writeFileSync(
      catalogPath,
      JSON.stringify({
        schemaVersion: 2,
        productVersion: version,
        entries: requiredComponentIdentities.map((identity) => ({
          ...identity,
          manifestSha256: "a".repeat(64)
        }))
      })
    );
    const source = resolve(root, "asar-source");
    const dist = resolve(source, "node_modules/@koed-labs/server/dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(
      resolve(dist, "component-store.js"),
      'import { productionComponentManifestCatalog } from "./component-manifest-catalog-data.js"; import { validateManifestCatalog } from "./component-manifest-catalog.js"; export const verify = () => validateManifestCatalog(productionComponentManifestCatalog);'
    );
    writeFileSync(
      resolve(dist, "component-manifest-catalog-data.js"),
      "export const productionComponentManifestCatalog = null;\n"
    );
    const appOutDir = resolve(root, "out");
    const resources = resolve(appOutDir, "Koed.app/Contents/Resources");
    mkdirSync(resolve(resources, "koed-runtime"), { recursive: true });
    writeFileSync(
      resolve(resources, "koed-runtime", "desktop-privacy-exclusions.json"),
      JSON.stringify({ schemaVersion: 1, packages: [] })
    );
    await createAsarFixture(
      createPackage,
      source,
      resolve(resources, "app.asar")
    );
    process.env.KOED_COMPONENT_MANIFEST_CATALOG = catalogPath;
    await assert.rejects(
      afterPack({
        appOutDir,
        electronPlatformName: "darwin",
        packager: { appInfo: { productFilename: "Koed" } }
      }),
      /Invalid component pin catalog record/
    );
  } finally {
    if (previous === undefined)
      delete process.env.KOED_COMPONENT_MANIFEST_CATALOG;
    else process.env.KOED_COMPONENT_MANIFEST_CATALOG = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

// Build an isolated Mac-only test CLI with the production npm builder. The
// developer checkout, component catalogs and public host list stay untouched.
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  cpSync,
  symlinkSync,
  mkdtempSync
} from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import assert from "node:assert/strict";
import {
  buildComponentManifestCatalog,
  requiredComponentIdentities
} from "../../../scripts/component-manifest-catalog.mjs";

const root = resolve(import.meta.dirname, "../../..");
const server = resolve(root, "packages/koed-server");
const version = JSON.parse(
  readFileSync(resolve(server, "package.json"), "utf8")
).version;
assert.equal(process.versions.node.split(".")[0], "24");
assert(process.env.GGUF_STAGE_DIR && process.env.MLX_STAGE_DIR);
assert(!process.env.MLX_UPGRADE_TEST && !process.env.MLX_CPU_TEST);
process.env.MLX_PACKAGE_VERSION = version;
const { catalog } = await import("./candidate-catalog.mjs");
assert(catalog.macos.mlx);
const components = resolve(process.env.MLX_COMPONENT_DIR);
const mac = requiredComponentIdentities.filter(
  ({ target }) => target.platform === "macos"
);
const componentCatalog = buildComponentManifestCatalog({
  version,
  required: mac,
  manifests: mac.map(({ component }) =>
    readFileSync(
      resolve(
        components,
        `koed-${component}-${version}-macos-arm64.tar.gz.manifest.json`
      )
    )
  )
});
componentCatalog.schemaVersion = 2;
// The builder checks the full product matrix. Other targets are deliberately
// unusable and there is no Linux native pin in this local-only candidate.
for (const id of requiredComponentIdentities.filter(
  ({ target }) => target.platform !== "macos"
))
  componentCatalog.entries.push({ ...id, manifestSha256: "0".repeat(64) });
mkdirSync(resolve(root, "scratch"), { recursive: true });
const work = mkdtempSync(resolve(root, "scratch/mlx-npm-"));
const source = resolve(work, "packages/koed-server");
mkdirSync(resolve(source, "src"), { recursive: true });
for (const path of ["dist", "package.json"])
  cpSync(resolve(server, path), resolve(source, path), { recursive: true });
symlinkSync(resolve(server, "node_modules"), resolve(source, "node_modules"));
cpSync(resolve(root, "LICENSE"), resolve(work, "LICENSE"));
mkdirSync(resolve(work, "scripts"));
for (const name of ["control-plane-bundle.mjs", "package-release-identity.mjs"])
  symlinkSync(resolve(root, "scripts", name), resolve(work, "scripts", name));
const builder = "scripts/build-public-server-package.mjs";
cpSync(resolve(root, builder), resolve(work, builder));
writeFileSync(
  resolve(source, "src/native-runtime-catalog-data.mjs"),
  "export const productionNativeRuntimeCatalog = " +
    JSON.stringify(catalog) +
    ";\n"
);
const pins = resolve(work, "components.json");
writeFileSync(pins, JSON.stringify(componentCatalog));
execFileSync(
  process.execPath,
  [builder, "--out-dir", resolve(work, "delivery")],
  {
    cwd: work,
    env: {
      ...process.env,
      npm_config_cache: resolve(work, "cache"),
      KOED_COMPONENT_MANIFEST_CATALOG: pins
    },
    stdio: ["ignore", "ignore", "inherit"]
  }
);
execFileSync("tar", ["-xzf", "delivery/tarballs/koed-labs-server.tgz"], {
  cwd: work
});
const cli = resolve(work, "package/bin/koed.js");
assert.equal(
  execFileSync(process.execPath, [cli, "--version"], {
    cwd: work,
    encoding: "utf8"
  }).trim(),
  version
);
process.stdout.write(cli + "\n");

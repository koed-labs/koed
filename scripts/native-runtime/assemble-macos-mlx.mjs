#!/usr/bin/env node
// Compose the native inputs before signing and freezing the macOS inventory.
// Only copy the verified PostgreSQL asset from the base distribution.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { mlxThirdPartyNotices } from "./core-artifact.mjs";
import {
  swiftMlxInputs,
  verifySwiftMlxBuild
} from "./swift-mlx-provenance.mjs";
import { sha256Files } from "./manifest-lib.mjs";

const { values } = parseArgs({
  options: {
    "postgres-source": { type: "string" },
    "build-dir": { type: "string" },
    "out-dir": { type: "string" },
    version: { type: "string" }
  }
});
const base = resolve(values["postgres-source"]);
const build = resolve(values["build-dir"]);
const out = resolve(values["out-dir"]);
const version = values.version;
if (!/^\d+\.\d+\.\d+$/.test(version ?? ""))
  throw new Error("Expected a native runtime version.");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const provenance = read(resolve(base, "provenance.json"));
const pinned = read(resolve(import.meta.dirname, "sources.macos-arm64.json"));
const postgres = read(resolve(base, "runtime-asset-manifest.json")).assets.find(
  (a) => a.id === "postgres"
);
if (
  provenance.source.kind !== "pinned-sources" ||
  postgres?.platform !== "macos" ||
  postgres.architecture !== "arm64"
)
  throw new Error("Expected a pinned macOS arm64 PostgreSQL asset.");
const sources = { platform: "macos", architecture: "arm64" };
for (const name of ["postgres", "pgvector", "openssl"]) {
  const source = provenance.source.manifest[name];
  if (
    source.sha256 !== pinned[name].sha256 ||
    source.version !== pinned[name].version
  )
    throw new Error("PostgreSQL input differs from approved sources: " + name);
  sources[name] = pinned[name];
}
const binary = resolve(build, "swift/koed-mlx-server");
const shader = resolve(build, "swift/mlx.metallib");
const swiftMlx = swiftMlxInputs();
verifySwiftMlxBuild(build, swiftMlx);
execFileSync("codesign", ["--verify", "--strict", binary]);
sources.swiftMlx = swiftMlx;
mkdirSync(out, { mode: 0o755 });
const copy = (src, dest) =>
  cpSync(src, resolve(out, dest), {
    recursive: true,
    verbatimSymlinks: true,
    force: false,
    errorOnExist: true
  });
copy(resolve(base, "postgres"), "postgres");
for (const name of ["postgres", "pgvector", "openssl"])
  copy(
    resolve(base, "third-party-licenses", name),
    "third-party-licenses/" + name
  );
const checkouts = resolve(build, "build/checkouts");
for (const pin of swiftMlx.dependencies) {
  const checkout = resolve(checkouts, pin.identity);
  const head = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], {
    encoding: "utf8"
  }).trim();
  const changes = execFileSync(
    "git",
    ["-C", checkout, "status", "--porcelain", "--ignore-submodules=none"],
    { encoding: "utf8" }
  );
  if (head !== pin.state.revision || changes.trim())
    throw new Error("Swift dependency differs from lock: " + pin.identity);
  const license = ["LICENSE", "LICENSE.txt"].find((file) =>
    existsSync(resolve(checkout, file))
  );
  if (!license) throw new Error("Missing Swift license: " + pin.identity);
  copy(
    resolve(checkout, license),
    "third-party-licenses/" + pin.identity + "/LICENSE"
  );
}
for (const [target, source] of Object.entries(mlxThirdPartyNotices))
  copy(resolve(checkouts, source), "third-party-licenses/" + target);
// Header-level notices from the locked MLX and SwiftNIO sources. Review
// these alongside the dependency versions when updating Package.resolved.
copy(
  resolve(import.meta.dirname, "swift-mlx-NOTICE.txt"),
  "third-party-licenses/mlx/NOTICE.txt"
);
copy(binary, "mlx/koed-mlx-server");
copy(shader, "mlx/mlx.metallib");
const expectedFiles = ["koed-mlx-server", "mlx.metallib"];
const asset = {
  id: "mlx",
  platform: "macos",
  architecture: "arm64",
  version: swiftMlx.version,
  packagedResourcePath: "mlx",
  installPath: "mlx",
  expectedFiles,
  executablePaths: { mlx_server: expectedFiles[0] },
  sha256: sha256Files(resolve(out, "mlx"), expectedFiles)
};
const write = (name, value) =>
  writeFileSync(resolve(out, name), JSON.stringify(value, null, 2) + "\n", {
    flag: "wx"
  });
write("provenance.json", {
  schemaVersion: 1,
  artifact: { platform: "macos", architecture: "arm64", version },
  source: { kind: "pinned-sources", manifest: sources }
});
write("runtime-asset-manifest.json", {
  schemaVersion: 1,
  assets: [postgres, asset]
});

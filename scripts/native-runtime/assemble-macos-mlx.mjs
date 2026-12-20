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
    "swift-sign-keychain": { type: "string" },
    "swift-sign-identity": { type: "string" },
    version: { type: "string" }
  }
});
const base = resolve(values["postgres-source"]);
const build = resolve(values["build-dir"]);
const out = resolve(values["out-dir"]);
const version = values.version;
const identity = values["swift-sign-identity"];
const keychain = values["swift-sign-keychain"];
if (keychain !== undefined && (!identity || !keychain))
  throw new Error("Expected a keychain and signing identity.");
if (identity !== undefined && !/^[a-f0-9]{40}$/i.test(identity))
  throw new Error(
    "Expected a Developer ID Application certificate fingerprint."
  );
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
// Package.resolved pins mlx-swift, whose C++ and C sources are gitlinks.
// Their versions need not match the Swift package or the shader wheel.
const submodules = {};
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
  if (pin.identity === "mlx-swift") {
    for (const name of ["mlx", "mlx-c"]) {
      const path = "Source/Cmlx/" + name;
      const revision = execFileSync(
        "git",
        ["-C", checkout, "rev-parse", head + ":" + path],
        { encoding: "utf8" }
      ).trim();
      const actual = execFileSync(
        "git",
        ["-C", resolve(checkout, path), "rev-parse", "HEAD"],
        { encoding: "utf8" }
      ).trim();
      if (actual !== revision)
        throw new Error("Unexpected MLX submodule: " + name);
      submodules[name] = revision;
    }
  }
  const license = ["LICENSE", "LICENSE.txt"].find((file) =>
    existsSync(resolve(checkout, file))
  );
  if (!license) throw new Error("Missing Swift license: " + pin.identity);
  copy(
    resolve(checkout, license),
    "third-party-licenses/" + pin.identity + "/LICENSE"
  );
}
sources.swiftMlx = { ...swiftMlx, submodules };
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
// Keep the original build receipt valid. Sign only the verified copy, before
// computing the asset hash and freezing the independent inventory.
if (identity) {
  const target = resolve(out, "mlx/koed-mlx-server");
  execFileSync("codesign", [
    "--force",
    "--timestamp",
    "--options",
    "runtime",
    "--identifier",
    "ai.koed.mlx-server",
    ...(keychain ? ["--keychain", keychain] : []),
    "--sign",
    identity,
    target
  ]);
  execFileSync("codesign", [
    "--verify",
    "--strict",
    "-R",
    '=anchor apple generic and identifier "ai.koed.mlx-server" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
    target
  ]);
}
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

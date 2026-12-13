import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256File, sha256Files } from "./manifest-lib.mjs";

// Reviewed local Windows x64 inputs only, not downloadable components.
// Each pin covers the sorted [relative name, SHA-256] pairs, including notices.
const pins = {
  postgres: "0e0a0eed8363c44544d4ae1eb260bf5ee98167310232405bde0bf739499f1102",
  "llama.cpp":
    "4ff817716a0dffc9e3b5a71a59aa5890ac3b4e9a7e973087a2fc4e339a8fa487"
};
export const windowsEngineVersions = {
  postgres: "postgresql-17.6-pgvector-0.8.3-utf8",
  llamaCpp: "b10514-cpu"
};
const manifestName = "runtime-asset-manifest.json";

function filesIn(root, prefix = "") {
  const entries = readdirSync(join(root, prefix), { withFileTypes: true });
  if (!entries.length) throw new Error("Empty Windows engine directory.");
  return entries.flatMap((entry) => {
    const name = prefix + entry.name;
    if (entry.isDirectory()) return filesIn(root, name + "/");
    if (!entry.isFile())
      throw new Error("Unsupported Windows engine entry: " + name);
    return [name];
  });
}

export function verifyWindowsEngineTree(root, expected) {
  if (!lstatSync(root).isDirectory())
    throw new Error("Expected an engine directory.");
  const files = filesIn(root).sort();
  const inventory = files.map((name) => [name, sha256File(join(root, name))]);
  const digest = createHash("sha256")
    .update(JSON.stringify(inventory))
    .digest("hex");
  if (digest !== expected)
    throw new Error("Windows engine inventory mismatch: " + root);
  return files;
}

export function verifyInstalledWindowsEngine(root, id) {
  if (!Object.hasOwn(pins, id)) throw new Error("Unknown Windows engine.");
  return verifyWindowsEngineTree(join(root, id), pins[id]);
}

export function verifyWindowsDesktopEngines(root, { packaged = false } = {}) {
  const names = readdirSync(root);
  const ids = Object.keys(pins);
  if (!packaged && !isDeepStrictEqual(names.sort(), [...ids].sort()))
    throw new Error(
      "Expected only postgres and llama.cpp in the Windows engine source."
    );
  if (packaged && ![...ids, manifestName].some((name) => names.includes(name)))
    return [];
  const assets = ids.map((id) => {
    const directory = join(root, id);
    const files = verifyInstalledWindowsEngine(root, id);
    if (!packaged) return;
    const pg = id === "postgres";
    return {
      id,
      platform: "windows",
      architecture: "x64",
      version: pg
        ? windowsEngineVersions.postgres
        : windowsEngineVersions.llamaCpp,
      packagedResourcePath: id,
      installPath: id,
      sha256: sha256Files(directory, files),
      expectedFiles: files,
      executablePaths: pg
        ? {
            initdb: "bin/initdb.exe",
            pg_ctl: "bin/pg_ctl.exe",
            psql: "bin/psql.exe",
            pg_config: "bin/pg_config.exe"
          }
        : { llama_server: "llama-server.exe" }
    };
  });
  if (packaged) {
    const manifest = JSON.parse(readFileSync(join(root, manifestName), "utf8"));
    for (const asset of manifest.assets) asset.expectedFiles.sort();
    if (!isDeepStrictEqual(manifest, { schemaVersion: 1, assets }))
      throw new Error("Unexpected Windows engine manifest.");
  }
  return ids;
}

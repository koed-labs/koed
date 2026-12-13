import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { writeRuntimeAssetManifest } from "./manifest-lib.mjs";

const executable = (path) => {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, "fixture\n", { mode: 0o755 });
};

test("Windows runtime manifest points at the distributed x64 executables", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-runtime-manifest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const postgres = {
    initdb: "bin/initdb.exe",
    pg_ctl: "bin/pg_ctl.exe",
    psql: "bin/psql.exe",
    pg_config: "bin/pg_config.exe"
  };
  for (const path of Object.values(postgres))
    executable(resolve(root, "postgres", path));
  executable(resolve(root, "llama.cpp", "llama-server.exe"));
  executable(resolve(root, "llama.cpp", "cpu", "llama-server.exe"));
  writeRuntimeAssetManifest({
    runtimeRoot: root,
    platform: "windows",
    architecture: "x64"
  });
  const { assets } = JSON.parse(
    readFileSync(resolve(root, "runtime-asset-manifest.json"), "utf8")
  );
  assert.deepEqual(
    assets.find((asset) => asset.id === "postgres").executablePaths,
    postgres
  );
  const llama = assets.find((asset) => asset.id === "llama.cpp");
  assert.deepEqual(llama.executablePaths, { llama_server: "llama-server.exe" });
  assert.deepEqual(llama.variants, [
    {
      backend: "cpu",
      executablePath: "cpu/llama-server.exe",
      requirements: { platform: "windows", architecture: "x64" }
    }
  ]);
});

test("runtime manifest records CPU and CUDA backend variants", () => {
  const root = mkdtempSync(resolve(tmpdir(), "koed-runtime-manifest-"));
  try {
    executable(resolve(root, "llama.cpp", "llama-server"));
    executable(resolve(root, "llama.cpp", "cpu", "llama-server"));
    executable(resolve(root, "llama.cpp", "cuda", "llama-server"));

    writeRuntimeAssetManifest({
      runtimeRoot: root,
      platform: "linux",
      architecture: "x64",
      versions: { llamaCpp: "b10514" }
    });

    const manifest = JSON.parse(
      readFileSync(resolve(root, "runtime-asset-manifest.json"), "utf8")
    );
    const llama = manifest.assets.find((asset) => asset.id === "llama.cpp");
    assert.deepEqual(llama.variants, [
      {
        backend: "cpu",
        executablePath: "cpu/llama-server",
        requirements: { platform: "linux", architecture: "x64" }
      },
      {
        backend: "cuda",
        executablePath: "cuda/llama-server",
        requirements: {
          platform: "linux",
          architecture: "x64",
          minimumCudaToolkit: "12.4",
          minimumDriverLinux: "550.54.14",
          discovery: "llama-server --list-devices"
        }
      }
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

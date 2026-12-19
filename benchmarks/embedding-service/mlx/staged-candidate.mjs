// For trusted, locally built test candidates. Inventory checks catch stale
// files but confer no authority to publish or enable a release.
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { verifyFrozenCore } from "../../../scripts/native-runtime/core-artifact.mjs";
import { sha256File } from "../../../scripts/native-runtime/manifest-lib.mjs";
import {
  validateComponentManifest,
  verifyExtractedComponent
} from "../../../packages/koed-server/dist/component-verification.js";

function verifyStage(directory, engine) {
  const root = resolve(directory, "koed-runtime");
  const pin = JSON.parse(
    readFileSync(resolve(directory, "core-candidate.json"), "utf8")
  );
  const manifest = verifyFrozenCore(root);
  assert.equal(manifest.recipeId, pin.recipeId);
  assert.equal(manifest.target.platform, "macos");
  assert.equal(manifest.target.architecture, "arm64");
  assert(manifest.components[engine]);
  assert.deepEqual(manifest.components, pin.components);
  assert.equal(
    sha256File(resolve(root, "native-core-manifest.json")),
    pin.manifestSha256
  );
  assert.equal(
    pin.archive,
    `koed-native-core-${pin.recipeId}-macos-arm64.tar.gz`
  );
  assert.equal(sha256File(resolve(directory, pin.archive)), pin.sha256);
  return {
    root,
    pin: {
      recipeId: pin.recipeId,
      archiveSha256: pin.sha256,
      manifestSha256: pin.manifestSha256
    }
  };
}

export async function stagedCandidate(env) {
  const swift = verifyStage(env.MLX_STAGE_DIR, "swiftMlx");
  const gguf = verifyStage(env.GGUF_STAGE_DIR, "llamaCpp");
  const components = resolve(env.MLX_COMPONENT_DIR);
  const base = resolve(components, "components/base");
  const version = JSON.parse(
    readFileSync(
      resolve(base, "node_modules/@koed-labs/server/package.json"),
      "utf8"
    )
  ).version;
  assert(/^\d+\.\d+\.\d+$/.test(version));
  const archive = `koed-base-${version}-macos-arm64.tar.gz`;
  const file = resolve(components, archive + ".manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  validateComponentManifest(manifest);
  assert.equal(manifest.archive.name, archive);
  assert.equal(manifest.productVersion, version);
  assert.equal(
    sha256File(resolve(components, archive)),
    manifest.archive.sha256
  );
  await verifyExtractedComponent(base, manifest);
  return {
    shared: resolve(base, "node_modules/@koed-labs/shared/dist"),
    service: resolve(base, "node_modules/@koed-labs/embedding-service/dist"),
    llama: resolve(gguf.root, "llama.cpp/llama-server"),
    mlx: resolve(swift.root, "mlx/koed-mlx-server"),
    pins: {
      version,
      baseArchiveSha256: manifest.archive.sha256,
      baseManifestSha256: sha256File(file),
      swift: swift.pin,
      gguf: gguf.pin
    }
  };
}

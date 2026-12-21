// Run on the build Mac. The destination Mac only needs stock macOS tools.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  formatEmbeddingRetrievalQuery,
  mlxCheckpoint,
  mlxCheckpointHash
} from "../../packages/shared/dist/index.js";
import { verifyApprovedMacosCore } from "./verify-approved-macos-core.mjs";
import { sha256File } from "./manifest-lib.mjs";

const { values } = parseArgs({
  options: {
    stage: { type: "string" },
    inventory: { type: "string" },
    sha256: { type: "string" },
    out: { type: "string" }
  }
});
const stage = resolve(values.stage);
const out = resolve(values.out);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const pin = read(resolve(stage, "core-candidate.json"));
assert(
  pin.components?.swiftMlx &&
    pin.target.platform === "macos" &&
    pin.target.architecture === "arm64"
);
assert.match(pin.recipeId, /^[0-9a-f]{64}$/);
assert.equal(
  pin.archive,
  "koed-native-core-" + pin.recipeId + "-macos-arm64.tar.gz"
);
const fullInventory = read(values.inventory);
const archivePath = resolve(stage, pin.archive);
const externalManifestPath = resolve(
  stage,
  "koed-runtime/native-core-manifest.json"
);
await verifyApprovedMacosCore({
  archivePath,
  externalManifestPath,
  fullInventory,
  approvedSha256: values.sha256,
  pin
});
const server = fullInventory.find(
  (entry) => entry.path === "mlx/koed-mlx-server"
);
const question = formatEmbeddingRetrievalQuery(
  "Which port does the preview webhook use?"
);
const document = "The preview webhook listens on port 4812.";
mkdirSync(out, { mode: 0o700 });
const archive = resolve(out, "runtime.tar.gz");
copyFileSync(archivePath, archive);
assert.equal(sha256File(archive), pin.sha256);
copyFileSync(
  resolve(import.meta.dirname, "check-mlx-host.sh"),
  resolve(out, "check-mlx-host.sh")
);
writeFileSync(
  resolve(out, "pins.json"),
  JSON.stringify(
    {
      inventory: values.sha256,
      archive: pin.sha256,
      manifest: pin.manifestSha256,
      server: server.sha256,
      shader: pin.components.swiftMlx.shaderSha256,
      checkpoint: mlxCheckpointHash,
      model: mlxCheckpoint.files,
      single: JSON.stringify({ input: [question] }),
      batch: JSON.stringify({ input: [document, question] })
    },
    null,
    2
  ) + "\n"
);

import { cpus, release } from "node:os";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import assert from "node:assert/strict";

const tag = process.env.MLX_PACKAGE_VERSION
  ? "v" + process.env.MLX_PACKAGE_VERSION
  : null;
const stage = resolve(process.env.MLX_STAGE_DIR);
const { archive, schemaVersion, kind, ...core } = JSON.parse(
  readFileSync(resolve(stage, "core-candidate.json"), "utf8")
);
assert.equal(schemaVersion, 1);
assert.equal(kind, "core");
assert.equal(archive, `koed-native-core-${core.recipeId}-macos-arm64.tar.gz`);
assert(core.components.swiftMlx);
core.url = `https://github.com/koed-labs/koed/releases/download/${tag ?? "native-core-" + core.recipeId}/${archive}`;
let gguf;
let ggufArchive;
if (process.env.GGUF_STAGE_DIR) {
  const {
    archive: name,
    schemaVersion: schema,
    kind: variant,
    ...pin
  } = JSON.parse(
    readFileSync(
      resolve(process.env.GGUF_STAGE_DIR, "core-candidate.json"),
      "utf8"
    )
  );
  assert.equal(schema, 1);
  assert.equal(variant, "core");
  assert.equal(name, `koed-native-core-${pin.recipeId}-macos-arm64.tar.gz`);
  assert(pin.components.llamaCpp);
  gguf = {
    ...pin,
    url: `https://github.com/koed-labs/koed/releases/download/${tag ?? "native-core-" + pin.recipeId}/${name}`
  };
  ggufArchive = resolve(process.env.GGUF_STAGE_DIR, name);
}
export const catalog = {
  schemaVersion: 2,
  linux: null,
  macos: {
    schemaVersion: 1,
    minimumCoreVersion: tag && gguf ? gguf.runtimeVersion : core.runtimeVersion,
    core: gguf ?? core,
    ...(gguf && process.env.MLX_UPGRADE_TEST !== "legacy"
      ? {
          mlx: {
            core,
            qualifiedHosts: [{ cpu: cpus()[0].model, darwin: release() }]
          }
        }
      : {}),
    cuda: null
  }
};
export { archive, stage, core, gguf, ggufArchive };

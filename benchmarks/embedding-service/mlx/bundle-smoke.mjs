import assert from "node:assert/strict";
import console from "node:console";
import process from "node:process";
import {
  createReadStream,
  mkdtempSync,
  readlinkSync,
  rmSync,
  writeFileSync,
  readdirSync
} from "node:fs";
import { resolve, basename } from "node:path";
import { Readable } from "node:stream";
import {
  mlxManifest,
  installMlxBundle,
  mlxBundleStatus
} from "../../../packages/koed-server/dist/mlx-model-bundle.js";

const models = mkdtempSync(resolve("scratch", "mlx-models-"));
const manifest = mlxManifest(models);
const fetchFile = async (url) =>
  new globalThis.Response(
    Readable.toWeb(
      createReadStream(
        resolve(process.env.MLX_BENCH_DIR, "model", basename(url))
      )
    )
  );
try {
  const active = manifest.modelPath;
  assert.equal((await mlxBundleStatus(manifest)).state, "missing");
  const controller = new globalThis.AbortController();
  await assert.rejects(
    installMlxBundle(manifest, {
      fetch: fetchFile,
      signal: controller.signal,
      onProgress: (event) => {
        if (event.completedBytes > 0) controller.abort();
      }
    }),
    { name: "AbortError" }
  );
  assert.deepEqual(readdirSync(models), []);
  const progress = [];
  await Promise.all([
    installMlxBundle(manifest, {
      fetch: fetchFile,
      onProgress: (event) => progress.push(event)
    }),
    installMlxBundle(manifest, { fetch: fetchFile })
  ]);
  assert.equal(progress.at(-1).phase, "complete");
  assert.equal(progress.at(-1).completedBytes, 644576603);
  assert(
    progress.every(
      (p, i) =>
        p.totalBytes === 644576603 &&
        (!i || progress[i - 1].completedBytes <= p.completedBytes)
    )
  );
  assert.equal((await mlxBundleStatus(manifest)).state, "installed");
  const pointer = readlinkSync(active);
  writeFileSync(resolve(active, "tokenizer.json"), "corrupt");
  assert.equal((await mlxBundleStatus(manifest)).state, "checksum_mismatch");
  await assert.rejects(
    installMlxBundle(manifest, {
      fetch: async () => new globalThis.Response("partial")
    }),
    /Incomplete/
  );
  assert.equal(readlinkSync(active), pointer);
  assert((await installMlxBundle(manifest, { fetch: fetchFile })).ok);
  assert.notEqual(readlinkSync(active), pointer);
  assert.equal((await mlxBundleStatus(manifest)).state, "installed");
  console.log(
    "Cancellation, concurrent activation, aggregate progress, corruption and repair passed"
  );
} finally {
  rmSync(models, { recursive: true, force: true });
}

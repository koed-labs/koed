import {
  archive,
  stage,
  core,
  gguf,
  ggufArchive,
  catalog
} from "./candidate-catalog.mjs";
import process from "node:process";
// Loaded only into the isolated test CLI. Substitute the build-time catalog
// and serve reviewed local bytes through fetch. Keep normal admission checks.
import { registerHooks } from "node:module";
import { createReadStream, statSync } from "node:fs";
import { resolve, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import assert from "node:assert/strict";
const home = process.env.KOED_HOME;
assert(home && basename(home).startsWith("mlx-smoke-"));
// An npm fixture already carries its own compiled authority. Only source
// runs need module substitution. Both paths verify the bytes they receive.
if (!process.env.MLX_PACKAGE_VERSION) {
  const target = pathToFileURL(
    resolve(
      process.env.KOED_REPO_ROOT,
      "packages/koed-server/dist/native-runtime-catalog-data.mjs"
    )
  ).href;
  if (process.env.MLX_SWITCH_TEST) {
    const { configureSwitchFixture } = await import("./switch-fixture.mjs");
    await configureSwitchFixture(catalog);
  }
  registerHooks({
    load(url, context, next) {
      if (url !== target) return next(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: `export const productionNativeRuntimeCatalog = ${JSON.stringify(catalog)};`
      };
    }
  });
}
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new globalThis.URL(input.url ?? input);
  if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    return originalFetch(input, init);
  assert(!process.env.MLX_OFFLINE, "Offline restart requested a download");
  let file;
  const version = process.env.MLX_PACKAGE_VERSION;
  const base = `https://github.com/koed-labs/koed/releases/download/v${version}/koed-base-${version}-macos-arm64.tar.gz`;
  if (version && [base, base + ".manifest.json"].includes(url.href)) {
    file = resolve(process.env.MLX_COMPONENT_DIR, basename(url.pathname));
  } else if (url.href === gguf?.url) {
    assert(
      process.env.MLX_CPU_TEST ||
        process.env.MLX_UPGRADE_TEST ||
        process.env.MLX_SWITCH_TEST
    );
    file = ggufArchive;
  } else if (
    url.href ===
    "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf"
  ) {
    assert(
      process.env.MLX_CPU_TEST ||
        process.env.MLX_UPGRADE_TEST ||
        process.env.MLX_SWITCH_TEST
    );
    file = process.env.GGUF_FIXTURE_PATH;
  } else if (url.href === core.url) {
    assert(
      !process.env.MLX_UPGRADE_TEST && process.env.MLX_CPU_TEST !== "fresh"
    );
    file = resolve(stage, archive);
  } else {
    assert(
      !process.env.MLX_UPGRADE_TEST && process.env.MLX_CPU_TEST !== "fresh"
    );
    assert.equal(url.origin, "https://huggingface.co");
    assert.match(
      url.pathname,
      /^\/mlx-community\/Qwen3-Embedding-0\.6B-8bit\/resolve\/407ad2329cd30702720aafe83f74a1ba30fdfbca\/(config\.json|tokenizer\.json|model\.safetensors)$/
    );
    file = resolve(process.env.MLX_BENCH_DIR, "model", basename(url.pathname));
  }
  return new globalThis.Response(
    Readable.toWeb(createReadStream(file, { signal: init?.signal })),
    { headers: { "content-length": String(statSync(file).size) } }
  );
};

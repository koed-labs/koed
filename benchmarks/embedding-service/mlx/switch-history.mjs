import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

// Only the disposable first startup gets the historical writer. All
// reviews and restarts use the current release without a test authority.
export function prepareHistory(context, release) {
  const { root, env, ports } = context;
  const writer = realpathSync(release);
  const scratch = realpathSync(resolve(root, "scratch"));
  assert.equal(env.MLX_SWITCH_TEST, "gguf-metal");
  assert.equal(dirname(writer), scratch);
  assert(basename(writer).startsWith("gguf-v1."));
  assert.equal(dirname(realpathSync(env.KOED_HOME)), scratch);
  assert(basename(env.KOED_HOME).startsWith("mlx-smoke-"));
  const { revision } = JSON.parse(
    readFileSync(resolve(writer, "writer.json"), "utf8")
  );
  assert.match(revision, /^[0-9a-f]{40}$/);
  return {
    MLX_TEST_WRITER: writer,
    MLX_TEST_PG_PORT: String(ports.postgres)
  };
}

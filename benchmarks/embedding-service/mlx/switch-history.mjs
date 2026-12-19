import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import * as shared from "../../../packages/shared/dist/index.js";
import { signOriginal } from "./legacy-sign.mjs";

// Keep the signing key in the parent. Only the disposable first startup
// gets the historical writer. All reviews and restarts use today's code.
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
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const authority = {
    rule: createHash("sha256")
      .update("fixture/switch/" + revision)
      .digest("hex"),
    publicKey: publicKey.export({ format: "jwk" }).x,
    allowWorkReuse: true
  };
  env.MLX_TEST_AUTHORITY = JSON.stringify(authority);
  let receipt;
  return {
    initialEnv: {
      MLX_TEST_WRITER: writer,
      MLX_TEST_PG_PORT: String(ports.postgres)
    },
    async observe(client) {
      [receipt] = await signOriginal(client, shared, [authority], privateKey);
    },
    publish() {
      assert(receipt);
      writeFileSync(
        shared.legacyGgufEvidencePath(env.KOED_HOME),
        JSON.stringify(receipt),
        { flag: "wx", mode: 0o600 }
      );
    }
  };
}

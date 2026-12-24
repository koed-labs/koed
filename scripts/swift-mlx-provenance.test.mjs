import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256File } from "./native-runtime/manifest-lib.mjs";
import { verifySwiftMlxBuild } from "./native-runtime/swift-mlx-provenance.mjs";

test("MLX assembly binds both outputs to the same build inputs", (t) => {
  const build = mkdtempSync(join(tmpdir(), "koed-mlx-receipt-"));
  t.after(() => rmSync(build, { recursive: true, force: true }));
  mkdirSync(join(build, "swift"));
  const binary = join(build, "swift/koed-mlx-server");
  const shader = join(build, "swift/mlx.metallib");
  writeFileSync(binary, "executable");
  writeFileSync(shader, "kernels");
  const inputs = {
    sourceSha256: "source",
    recipeSha256: "recipe",
    shaderSha256: sha256File(shader)
  };
  const verify = () => verifySwiftMlxBuild(build, inputs);
  assert.throws(verify, /swift-build.json/);
  writeFileSync(
    join(build, "swift-build.json"),
    JSON.stringify({ inputs, binarySha256: sha256File(binary) })
  );
  verify();
  for (const key of ["sourceSha256", "recipeSha256"])
    assert.throws(
      () => verifySwiftMlxBuild(build, { ...inputs, [key]: "changed" }),
      /inputs changed/
    );
  writeFileSync(shader, "other");
  assert.throws(verify, /shader/);
  writeFileSync(shader, "kernels");
  writeFileSync(binary, "other");
  assert.throws(verify, /executable/);
});

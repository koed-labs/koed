import assert from "node:assert/strict";
import process from "node:process";
import { basename } from "node:path";
import { createAccelerationManagement } from "../../../packages/koed-server/dist/acceleration-management.js";
import { resolveKoedServerPaths } from "../../../packages/koed-server/dist/paths.js";
const paths = resolveKoedServerPaths();
assert(
  basename(paths.koedHome).startsWith("mlx-smoke-") &&
    process.env.MLX_SWITCH_TEST
);
const management = createAccelerationManagement({
  paths,
  environment: () => process.env
});
const before = await management.inspect(true);
const [target, id, count, mode] = process.argv.slice(2);
assert(before.switchTargets?.includes(target));
const review = await management.previewSwitch(target);
assert(review.allowed, review.reason);
assert.equal(review.planId, id);
assert.equal(review.coverage.verified, Number(count));
let consent = review;
if (mode === "race") {
  const { raceSwitch } = await import("./switch-race.mjs");
  consent = await raceSwitch(paths, management, target, review);
}
const result =
  process.env.MLX_SWITCH_UI === "1"
    ? await (
        await import("./switch-renderer.mjs")
      ).switchFromRenderer(management, consent, mode === "normal")
    : await management.install(
        {
          mode: "switch-embedding",
          expectedRevision: before.revision,
          confirmEmbeddingSwitch: { target, planId: consent.planId }
        },
        new globalThis.AbortController().signal,
        () => {}
      );
assert.equal(result.validation, "inference");
assert.equal(
  result.snapshot.model.runtimeKind,
  target === "mlx-metal" ? "swift-mlx" : "llama-server"
);
assert.equal(
  result.snapshot.preference,
  target === "gguf-cpu" ? "cpu" : "auto"
);

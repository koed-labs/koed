// Exercise the same source Desktop management bridge used for onboarding.
// Run only through installer-smoke with its disposable home and catalog.
import assert from "node:assert/strict";
import process from "node:process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { createAccelerationManagement } from "../../../packages/koed-server/dist/acceleration-management.js";
import { resolveKoedServerPaths } from "../../../packages/koed-server/dist/paths.js";
import { mlxModelKey } from "../../../packages/shared/dist/index.js";

const paths = resolveKoedServerPaths();
assert(basename(paths.koedHome).startsWith("mlx-smoke-"));
const manager = createAccelerationManagement({
  paths,
  environment: () => process.env
});
const plan = manager.runtimeStatus();
assert.equal(plan.state, "missing");
assert.equal(plan.embeddingRuntime, "swift-mlx");
assert(plan.downloadBytes > 0 && plan.requiredFreeBytes > plan.downloadBytes);
const before = await manager.inspect(true);
assert.equal(before.runtimeReadOnlyReason, null);
const choice = { mode: "core", expectedRevision: before.revision };
const cancelled = new globalThis.AbortController();
cancelled.abort();
await assert.rejects(
  manager.install(choice, cancelled.signal, () => {}),
  /cancel/i
);
assert.equal(manager.runtimeStatus().state, "missing");

// Simulate a full disk for this test process only. Refuse the download
// before staging and leave setup available for a retry.
const statfs = fs.statfsSync;
try {
  fs.statfsSync = (...args) => {
    const stat = statfs(...args);
    if (args[0] === paths.koedHome + "/runtime/native")
      stat.bavail = typeof stat.bavail === "bigint" ? 0n : 0;
    return stat;
  };
  syncBuiltinESMExports();
  await assert.rejects(
    manager.install(choice, new globalThis.AbortController().signal, () => {}),
    /free more disk space/i
  );
  assert.equal(manager.runtimeStatus().state, "missing");
} finally {
  fs.statfsSync = statfs;
  syncBuiltinESMExports();
}

const phases = new Set();
const result = await manager.install(
  choice,
  new globalThis.AbortController().signal,
  (progress) => {
    phases.add(progress.phase);
    if (progress.phase === "downloading")
      assert.equal(progress.totalBytes, plan.downloadBytes);
  }
);
assert(result.changed);
for (const phase of [
  "checking",
  "downloading",
  "verifying",
  "inference",
  "activating"
])
  assert(phases.has(phase));
assert.equal(result.snapshot.model.runtimeKind, "swift-mlx");
assert.equal(result.snapshot.model.key, mlxModelKey);
assert.equal(manager.runtimeStatus().state, "installed");
assert.equal(result.snapshot.model.present, true);
assert.equal(result.validation, "inference");

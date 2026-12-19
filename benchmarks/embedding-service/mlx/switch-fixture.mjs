// Only the isolated source smoke test loads this module. Use the same
// compiler, artifact admission and plan checks as the public build.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve, dirname } from "node:path";
import process from "node:process";
import { cpus, release as darwinRelease } from "node:os";
import { pathToFileURL } from "node:url";

export async function configureSwitchFixture(catalog) {
  const root = resolve(import.meta.dirname, "../../..");
  assert.equal(dirname(process.env.KOED_HOME), resolve(root, "scratch"));
  const compiled = pathToFileURL(
    resolve(root, "packages/shared/dist/embedding-compatibility.js")
  ).href;
  const data = pathToFileURL(
    resolve(root, "packages/shared/dist/embedding-permissions.js")
  ).href;
  if (process.env.MLX_TEST_AUTHORITY) {
    const authority = JSON.parse(process.env.MLX_TEST_AUTHORITY);
    const authorities = pathToFileURL(
      resolve(root, "packages/shared/dist/legacy-gguf-authorities.js")
    ).href;
    const workflow = pathToFileURL(
      resolve(root, "apps/worker/dist/embedding-workflow.js")
    ).href;
    const writer = pathToFileURL(
      resolve(import.meta.dirname, "switch-writer.mjs")
    ).href;
    registerHooks({
      resolve(specifier, context, next) {
        const entry = next(specifier, context);
        return process.env.MLX_TEST_WRITER && entry.url === workflow
          ? { ...entry, url: writer }
          : entry;
      },
      load(url, context, next) {
        return url === authorities
          ? {
              format: "module",
              shortCircuit: true,
              source:
                "export const legacyGgufAuthorities=" +
                JSON.stringify([authority])
            }
          : next(url, context);
      }
    });
  }
  const { embeddingContractId, localMlxEpoch, compileEmbeddingPolicy } =
    await import(compiled + "?fixture");
  const permissions = ["gguf-cpu", "gguf-metal"].flatMap((producer) => {
    const gguf = embeddingContractId(producer);
    const uses =
      process.env.MLX_SWITCH_PEER === "1"
        ? ["recall", "work", "import"]
        : ["recall", "work"];
    return uses.flatMap((use) => [
      { consumer: gguf, document: localMlxEpoch, use },
      { consumer: localMlxEpoch, document: gguf, use }
    ]);
  });
  const release = process.env.MLX_TEST_POLICY;
  if (release) {
    assert(["unrelated", "withdraw"].includes(release));
    if (release === "withdraw") {
      const removed = permissions.findIndex(
        (entry) => entry.consumer === localMlxEpoch && entry.use === "recall"
      );
      assert(removed >= 0);
      permissions.splice(removed, 1);
    }
    // Simulate a future change to a completely separate permission.
    permissions.push({
      consumer: embeddingContractId("gguf-cuda"),
      document: localMlxEpoch,
      use: "recall"
    });
  }
  const { revision: rule } = compileEmbeddingPolicy(permissions);
  // The initial import cached the empty permissions. Resolve subsequent
  // imports to a distinct fixture URL in this child process only.
  registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      return resolved.url === data
        ? { ...resolved, url: data + "?fixture" }
        : resolved;
    },
    load(url, context, next) {
      return url === data + "?fixture"
        ? {
            format: "module",
            shortCircuit: true,
            source:
              "export const releaseEmbeddingPermissions=" +
              JSON.stringify(permissions)
          }
        : next(url, context);
    }
  });
  const { core, mlx } = catalog.macos;
  catalog.macos.minimumCoreVersion = core.runtimeVersion;
  const host = { cpu: cpus()[0].model, darwin: darwinRelease() };
  mlx.qualifiedHosts =
    process.env.MLX_SWITCH_TEST === "mlx-metal" ? [host] : [];
  const destinations = ["gguf-metal", "gguf-cpu"];
  if (release !== "withdraw") destinations.push("mlx-metal");
  mlx.switches = destinations.map((target) => ({
    ...host,
    rule,
    target,
    sourceRecipeId: (target === "mlx-metal" ? core : mlx.core).recipeId,
    targetRecipeId: (target === "mlx-metal" ? mlx.core : core).recipeId
  }));
  assert.equal((await import(compiled)).releaseEmbeddingPolicy.revision, rule);
}

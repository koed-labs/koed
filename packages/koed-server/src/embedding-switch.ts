import { statfsSync } from "node:fs";
import { cpus, release } from "node:os";
import { resolve } from "node:path";
import {
  localPairApproved,
  localEmbeddingRule,
  releaseEmbeddingPolicy,
  type LocalRetrieval
} from "@koed-labs/shared";
import { canonicalArtifactJson } from "./artifact-canonical-json.mjs";
import { resolveKoedServerConfig } from "./config.js";
import { withStoppedRuntime } from "./generation-lifecycle.js";
import { ggufModelBytes, verifyCpuModel } from "./mac-cpu-transition.js";
import {
  canonicalProcessing,
  inspectMixedIndex,
  MigrationBlocked,
  standardMigrationDatabase
} from "./mlx-migration.js";
import {
  mlxBundleStatus,
  mlxManifest,
  mlxModelBytes
} from "./mlx-model-bundle.js";
import { nativeDigest } from "./native-payload-admission.js";
import {
  getNativeRuntimeCatalog,
  type NativeRuntimeCatalog
} from "./native-runtime-catalog.js";
import {
  nativePathExists,
  payloadRoot,
  readNativeSelectionForSwitch,
  readNativeSelection
} from "./native-selection.js";
import type { KoedServerPaths } from "./paths.js";

export type SwitchTarget = "mlx-metal" | "gguf-metal" | "gguf-cpu";
export type SwitchConsent = { target: SwitchTarget; planId: string };
type Coverage = Awaited<ReturnType<typeof inspectMixedIndex>>["coverage"];
type Costs = {
  modelBytes: number;
  downloadBytes: number;
  requiredFreeBytes: number;
};
export class SwitchBlocked extends MigrationBlocked {
  constructor(
    message: string,
    readonly coverage?: Coverage
  ) {
    super(message);
  }
}

export function checkSwitchCoverage(
  coverage: Coverage,
  reuseLegacyGguf = false
) {
  const { unsupported, incomplete, invalid, team, claims } = coverage;
  const historical = reuseLegacyGguf ? 0 : coverage.historical;
  if (historical || unsupported || incomplete || invalid || team || claims) {
    const sources = (count: number) =>
      count + (count === 1 ? " source" : " sources");
    const reasons = [
      historical &&
        `Koed couldn’t verify how ${sources(historical)} ${historical === 1 ? "was" : "were"} originally processed.`,
      unsupported && `Koed can’t use ${sources(unsupported)} with this setup.`,
      invalid + incomplete &&
        `Koed couldn’t verify all the data for ${sources(invalid + incomplete)}.`,
      team && "Team embeddings require separate approval.",
      claims && "Wait for active device work to finish."
    ].filter(Boolean);
    throw new SwitchBlocked(
      [...reasons, "Keep the current runtime."].join(" "),
      coverage
    );
  }
}

function approvedSwitch(
  catalog: NativeRuntimeCatalog,
  selected: ReturnType<typeof readNativeSelection>,
  destination: SwitchTarget
) {
  const swift = destination === "mlx-metal";
  const engine: "swift-mlx" | "llama-server" = swift
    ? "swift-mlx"
    : "llama-server";
  const cpu = cpus()[0]?.model,
    darwin = release();
  const rule = releaseEmbeddingPolicy.revision;
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    !/^\d+\.\d+\.\d+$/.test(darwin) ||
    Number(darwin.split(".")[0]) < 25 ||
    !("mlx" in catalog) ||
    !catalog.mlx ||
    !selected ||
    !("llamaCpp" in catalog.core.components) ||
    catalog.core.components.llamaCpp.version !== "b10514" ||
    !localPairApproved(engine, "recall") ||
    !localPairApproved(engine, "work")
  )
    return null;
  const source = swift ? catalog.core : catalog.mlx.core;
  const target = swift ? catalog.mlx.core : catalog.core;
  if (selected.pin.recipeId !== source.recipeId) return null;

  // Paired Mac builds support both directions by default. A catalog that
  // explicitly limits destinations must still be respected, even if empty.
  const restrictions = catalog.mlx.switches;
  if (
    restrictions &&
    !restrictions.some(
      (entry) =>
        entry.cpu === cpu &&
        entry.darwin === darwin &&
        entry.rule === rule &&
        entry.target === destination &&
        entry.sourceRecipeId === source.recipeId &&
        entry.targetRecipeId === target.recipeId
    )
  )
    return null;
  return { swift, engine, cpu, darwin, rule, target };
}

// Discovery is read-only. Checking the actual index requires an explicit review.
export function availableSwitchTargets(
  paths: KoedServerPaths,
  metal: boolean
): SwitchTarget[] {
  if (process.platform !== "darwin" || process.arch !== "arm64") return [];
  try {
    const catalog = getNativeRuntimeCatalog();
    if (!("mlx" in catalog) || !catalog.mlx) return [];
    // Before the first database start there is nothing to review. Keep
    // the direct CPU setup available instead of offering an unusable review.
    if (!nativePathExists(resolve(paths.postgresDataDir, "PG_VERSION")))
      return [];
    const selected = readNativeSelection(paths, catalog);
    const targets: SwitchTarget[] = ["mlx-metal", "gguf-metal", "gguf-cpu"];
    return targets.filter(
      (target) =>
        (metal || target === "gguf-cpu") &&
        approvedSwitch(catalog, selected, target)
    );
  } catch {
    return [];
  }
}

// Called under stopped-runtime ownership before staging and immediately
// before activation. Only staging may change the original download quote.
export async function embeddingSwitchPlan(
  paths: KoedServerPaths,
  env: NodeJS.ProcessEnv,
  catalog: NativeRuntimeCatalog,
  selected: ReturnType<typeof readNativeSelection>,
  destination: SwitchTarget,
  reviewed?: Costs
) {
  const approved = approvedSwitch(catalog, selected, destination);
  if (!approved || !selected)
    throw new SwitchBlocked(
      "This release hasn’t verified this switch on this Mac."
    );
  const { swift, engine, cpu, darwin, rule, target } = approved;
  const config = resolveKoedServerConfig(paths, env, { strict: true });
  if (
    config.dependencyMode !== "bundled-local" ||
    !canonicalProcessing(env) ||
    !standardMigrationDatabase(env) ||
    paths.modelsDir !== resolve(paths.koedHome, "models") ||
    [
      "KOED_HARDWARE_ACCELERATION",
      "KOED_EMBEDDING_ACCELERATION",
      "KOED_EMBEDDING_DEVICE",
      "PRIVACY_RUNTIME_PROVIDER",
      "EMBEDDING_MODEL",
      "MODEL_KEY"
    ].some((key) => env[key]?.trim())
  )
    throw new SwitchBlocked(
      "Switching requires the standard bundled database and model with no Operator overrides."
    );
  let hasGguf: boolean;
  try {
    hasGguf = verifyCpuModel(paths) !== null;
  } catch {
    throw new SwitchBlocked(
      "Koed couldn’t verify the GGUF model. Check the installed files."
    );
  }
  if (reviewed && !swift && !hasGguf)
    throw new SwitchBlocked(
      "The GGUF model is missing. Review the download before switching."
    );
  if (swift && !hasGguf)
    throw new SwitchBlocked(
      "Koed couldn’t verify the GGUF model. Check the installed files."
    );
  const mlx = await mlxBundleStatus(mlxManifest(paths.modelsDir));
  if (reviewed && swift && mlx.state === "missing")
    throw new SwitchBlocked(
      "The MLX model is missing. Review the download before switching."
    );
  if (mlx.state !== "installed" && (!swift || mlx.state !== "missing"))
    throw new SwitchBlocked(
      "Koed couldn’t verify the MLX model. Check the installed files."
    );
  const {
    coverage,
    authorityDigest,
    indexDigest,
    hasSignedObservation,
    ...index
  } = await inspectMixedIndex(
    paths,
    selected.root,
    env.POSTGRES_DB?.trim() || "koed",
    engine
  );
  if (
    selected.localRetrieval &&
    selected.localRetrieval.database !== index.database
  )
    throw new SwitchBlocked(
      "The selected runtime belongs to a different database.",
      coverage
    );
  // GGUF reads its own historical rows directly. Only MLX needs a grant,
  // and a signed observation limits it to the sources verified by the audit.
  // approvedSwitch already checked both permissions for the destination.
  const grantLegacyGguf =
    swift && coverage.historical > 0 && !hasSignedObservation;
  checkSwitchCoverage(coverage, !swift || grantLegacyGguf);
  const identity = {
    version: 2 as const,
    rule: localEmbeddingRule(engine, "local"),
    target: engine,
    sourceSelection: selected.id,
    ...(grantLegacyGguf ? { legacyGguf: "qwen3-0.6b-v1" as const } : {}),
    ...index
  };
  const localRetrieval: LocalRetrieval = { ...identity, indexDigest };
  const coreNeeded = !nativePathExists(payloadRoot(paths, target));
  const modelBytes =
    reviewed?.modelBytes ??
    (swift
      ? mlx.state === "installed"
        ? 0
        : mlxModelBytes
      : hasGguf
        ? 0
        : ggufModelBytes);
  const downloadBytes =
    reviewed?.downloadBytes ??
    modelBytes + (coreNeeded ? target.archiveBytes : 0);
  const requiredFreeBytes =
    reviewed?.requiredFreeBytes ??
    downloadBytes + (coreNeeded ? target.expandedBytes : 0) + 128 * 1024 * 1024;
  const costs = { modelBytes, downloadBytes, requiredFreeBytes };
  const policy = destination === "gguf-cpu" ? "cpu" : "auto";
  const terms = {
    home: paths.koedHome,
    rule,
    target,
    destination,
    cpu,
    darwin,
    currentPolicy: config.hardwareAcceleration,
    policy,
    ...costs
  };
  const planId = nativeDigest(
    canonicalArtifactJson({ ...terms, localRetrieval, coverage })
  );
  // A running Desktop resumes indexing while the user decides. Compare the
  // terms of two successful audits without treating verified writes as a
  // change of authority. Only the exact, fully audited planId can install.
  const reviewKey = nativeDigest(
    canonicalArtifactJson({ ...terms, identity, authorityDigest })
  );
  return {
    planId,
    reviewKey,
    localRetrieval,
    target,
    coverage,
    currentPolicy: config.hardwareAcceleration,
    policy,
    ...costs
  };
}

export async function previewEmbeddingSwitch(
  paths: KoedServerPaths,
  env: NodeJS.ProcessEnv,
  owner: Parameters<typeof withStoppedRuntime>[1],
  destination: SwitchTarget,
  options?: { desktopReview: boolean }
) {
  try {
    const catalog = getNativeRuntimeCatalog();
    return await withStoppedRuntime(paths, owner, async () => {
      const plan = await embeddingSwitchPlan(
        paths,
        env,
        catalog,
        readNativeSelectionForSwitch(paths, catalog),
        destination
      );
      const disk = statfsSync(paths.koedHome);
      const availableFreeBytes = disk.bavail * disk.bsize;
      if (availableFreeBytes < plan.requiredFreeBytes)
        throw new SwitchBlocked(
          "Free more disk space before switching.",
          plan.coverage
        );
      return {
        allowed: true as const,
        current: destination === "mlx-metal" ? "llama-server" : "swift-mlx",
        currentPolicy: plan.currentPolicy,
        availableFreeBytes,
        destination,
        planId: plan.planId,
        ...(options?.desktopReview ? { reviewKey: plan.reviewKey } : {}),
        coverage: plan.coverage,
        modelCached: plan.modelBytes === 0,
        runtimeCached: plan.downloadBytes === plan.modelBytes,
        downloadBytes: plan.downloadBytes,
        requiredFreeBytes: plan.requiredFreeBytes
      };
    });
  } catch (error) {
    return {
      allowed: false as const,
      destination,
      reason:
        error instanceof MigrationBlocked
          ? error.message
          : "Koed couldn’t verify the stopped installation. Keep the current runtime.",
      ...(error instanceof SwitchBlocked && error.coverage
        ? { coverage: error.coverage }
        : {})
    };
  }
}

export type SwitchPreview = Awaited<ReturnType<typeof previewEmbeddingSwitch>>;

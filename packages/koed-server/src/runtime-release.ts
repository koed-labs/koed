import { embeddingSwitchPlan, type SwitchConsent } from "./embedding-switch.js";
import {
  previewCpuTransition,
  planCpuTransition,
  ensureCpuModel,
  verifyCpuModel,
  ggufModelBytes
} from "./mac-cpu-transition.js";
import { migrationPlan, MigrationBlocked } from "./mlx-migration.js";
import {
  installMlxBundle,
  mlxBundleStatus,
  mlxManifest,
  mlxModelBytes
} from "./mlx-model-bundle.js";
import {
  stageCpuPreference,
  stageAutoPreference,
  settleCpuPreference
} from "./config.js";
import { metalDeviceAvailable } from "./metal-device.js";
import { assertMlxPolicy } from "./embedding-selection.js";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
  lstatSync,
  realpathSync,
  readlinkSync
} from "node:fs";
import { dirname, resolve } from "node:path";
import { cpus, release as kernelRelease } from "node:os";
import { nativeCommand } from "./native-validation-process.js";
import { resolveKoedRuntimeOwner } from "./app-runtime.js";
import type { DownloadProgress } from "./bounded-download.js";
import {
  getNativeRuntimeCatalog,
  compareNativeVersions,
  nativeKind,
  type NativeCorePin,
  type NativeRuntimeCatalog,
  type NativePin
} from "./native-runtime-catalog.js";
import {
  readNativeMetadata,
  syncNativeDirectory
} from "./native-payload-admission.js";
import {
  activateNativeSelection,
  assertStartableCore,
  coreStartBlocker,
  composeNativeSelection,
  payloadRoot,
  currentNativeId,
  nativePathExists,
  nativeStore,
  readNativeSelection,
  readNativeSelectionForSwitch,
  NativeSelectionPolicyError,
  releaseInstallCommand,
  NativeSelectionTargetError
} from "./native-selection.js";
import {
  assertDirectoryChain,
  withStoppedRuntime
} from "./generation-lifecycle.js";
import {
  chooseCuda,
  embeddingPolicy,
  preservedCudaFailure,
  stageNativeAsset,
  type CudaAssetChoice
} from "./runtime-release-assets.js";
import {
  validateMacCpu,
  validateMacGguf,
  checkCudaHost,
  validateStagedCuda
} from "./runtime-release-validation.js";
import { postgresDataDirectory, type KoedServerPaths } from "./paths.js";
import {
  resolveDesktopRuntimeOwner,
  type DesktopRuntimeCapability
} from "./desktop-runtime-capability.js";

const reserve = 128 * 1024 * 1024;
class MacCudaPolicyError extends Error {
  constructor() {
    super(
      "CUDA is not supported by the macOS release runtime. Set KOED_EMBEDDING_ACCELERATION to auto or metal before installing or starting."
    );
  }
}
function assertMacPolicy(platform: string, policy: string): void {
  if (platform === "macos" && policy === "cuda") throw new MacCudaPolicyError();
}
export function assertReleaseHost(
  host = {
    platform: process.platform as string,
    arch: process.arch as string,
    kernel: kernelRelease(),
    libc:
      process.platform !== "linux"
        ? ""
        : ((
            process.report.getReport() as {
              header?: { glibcVersionRuntime?: string };
            }
          ).header?.glibcVersionRuntime ?? "")
  }
): void {
  if (host.platform === "darwin" && host.arch === "arm64") {
    if (
      !/^\d+\.\d+\.\d+$/.test(host.kernel) ||
      Number(host.kernel.split(".")[0]) < 23
    )
      throw new Error(
        "The release provider requires macOS 14 or later on arm64. Upgrade macOS before installing the release runtime."
      );
    return;
  }
  const libc = host.libc;
  const [major, minor] = libc.split(".").map(Number);
  if (
    host.platform !== "linux" ||
    host.arch !== "x64" ||
    !/^\d+\.\d+(\.\d+)?$/.test(libc) ||
    !(major! > 2 || (major === 2 && minor! >= 35))
  )
    throw new Error(
      "The release provider requires Linux x64 and glibc 2.35 or later. On a host supported by Homebrew, install Homebrew and its host prerequisites, then run koed runtime install --provider homebrew --dependency-mode bundled-local."
    );
}

function assertMlxTarget(
  pin: NativeCorePin,
  environment: NodeJS.ProcessEnv,
  policy: string
) {
  if (!("swiftMlx" in pin.components)) return;
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    !(Number(kernelRelease().split(".")[0]) >= 25)
  )
    throw new Error(
      "This MLX payload requires Apple silicon and macOS 26 or later."
    );
  assertMlxPolicy(environment, policy);
}

// The capability policy applies only to fresh installs. Always repair an
// existing runtime in its recorded format, even after eligibility withdrawal.
export function plannedNativeCore(
  catalog: NativeRuntimeCatalog,
  selected: NativeCorePin | undefined,
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  policy: string,
  host?: { cpu: string; darwin: string },
  checkMetal = metalDeviceAvailable
): NativeCorePin {
  if (!("mlx" in catalog) || !catalog.mlx) return catalog.core;
  if (selected)
    return "swiftMlx" in selected.components ? catalog.mlx.core : catalog.core;
  if (policy !== "auto" && policy !== "metal") return catalog.core;
  if (
    nativePathExists(
      resolve(postgresDataDirectory(paths, environment), "PG_VERSION")
    ) ||
    nativePathExists(
      resolve(paths.modelsDir, "Qwen3-Embedding-0.6B-Q8_0.gguf")
    ) ||
    nativePathExists(paths.lastVerificationPath) ||
    environment.KOED_DEPENDENCY_MODE === "external" ||
    [
      "LLAMA_SERVER_BINARY",
      "EMBEDDING_LLAMA_SERVER_BINARY",
      "EMBEDDING_MODEL_KEY",
      "MODEL_KEY",
      "EMBEDDING_MODEL"
    ].some((key) => environment[key]?.trim())
  )
    return catalog.core;
  try {
    assertMlxPolicy(environment, policy);
  } catch {
    return catalog.core;
  }
  const fresh = catalog.mlx.freshInstall;
  if (
    !fresh?.enabled ||
    process.platform !== "darwin" ||
    process.arch !== "arm64"
  )
    return catalog.core;
  // macOS 26 starts at Darwin 25. A native arm64 process excludes Rosetta.
  const darwin = host?.darwin ?? kernelRelease();
  if (!/^\d+\.\d+\.\d+$/.test(darwin) || Number(darwin.split(".")[0]) < 25)
    return catalog.core;
  if (fresh.exclusions.length) {
    const cpu = host?.cpu ?? cpus()[0]?.model;
    if (
      fresh.exclusions.some(
        (rule) =>
          (!rule.cpu || !cpu || rule.cpu === cpu) &&
          (!rule.darwin || rule.darwin === darwin)
      )
    )
      return catalog.core;
  }
  return checkMetal() ? catalog.mlx.core : catalog.core;
}

export function collectReleaseRuntimeStatus(
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv = process.env
) {
  assertReleaseHost();
  const policy = embeddingPolicy(paths, environment);
  const catalog = getNativeRuntimeCatalog();
  const selected = readNativeSelection(paths, catalog);
  // Share the actual probe result with Desktop, including a failed check.
  // Existing homes and deployments without an MLX policy never need this probe.
  let metalAvailable: boolean | undefined;
  const plan = (preference: string) =>
    plannedNativeCore(
      catalog,
      selected?.pin,
      paths,
      environment,
      preference,
      undefined,
      () => (metalAvailable ??= metalDeviceAvailable())
    );
  const planned = plan(policy);
  if (!selected) {
    // A saved CPU choice changes the selected core, not the provider that
    // supplies it. Check what automatic processing would select in this home.
    const paired =
      "mlx" in catalog &&
      catalog.mlx &&
      (policy === "cpu" ? plan("auto") : planned) === catalog.mlx.core
        ? catalog.mlx
        : undefined;
    const downloadBytes =
      planned.archiveBytes +
      ("swiftMlx" in planned.components ? mlxModelBytes : 0);
    return {
      ok: false,
      provider: "release",
      state: "missing",
      ...(metalAvailable === undefined ? {} : { metalAvailable }),
      ...(paired
        ? {
            freshMacSetup: {
              mlxDownloadBytes: paired.core.archiveBytes + mlxModelBytes,
              cpuDownloadBytes: catalog.core.archiveBytes + ggufModelBytes
            }
          }
        : {}),
      embeddingRuntime:
        "swiftMlx" in planned.components ? "swift-mlx" : "llama-server",
      downloadBytes,
      requiredFreeBytes: downloadBytes + planned.expandedBytes + reserve,
      pinnedCoreId: planned.recipeId,
      installedCudaId: null,
      pinnedCudaId: catalog.cuda?.recipeId ?? null,
      executionPolicy: policy,
      message: `Install the ${catalog.core.target.platform === "macos" && policy !== "cpu" ? "Metal" : "CPU"} runtime with ${releaseInstallCommand}.`
    };
  }
  const blocker = coreStartBlocker(selected.pin, catalog);
  if (blocker)
    return {
      ok: false,
      provider: "release",
      state: "incompatible",
      selectionId: selected.id,
      installedCoreId: selected.pin.recipeId,
      pinnedCoreId: planned.recipeId,
      installedCudaId: selected.cuda?.recipeId ?? null,
      pinnedCudaId: catalog.cuda?.recipeId ?? null,
      executionPolicy: policy,
      runtimeVersion: selected.pin.runtimeVersion,
      message: `${blocker}. Stop Koed and run ${releaseInstallCommand}.`
    };
  const coreOutdated = selected.pin.recipeId !== planned.recipeId;
  const cudaOutdated = !!(
    selected.cuda &&
    catalog.cuda &&
    selected.cuda.recipeId !== catalog.cuda.recipeId
  );
  const outdated = coreOutdated || cudaOutdated;
  return {
    ok: true,
    provider: "release",
    state: outdated ? "outdated" : "installed",
    ...("swiftMlx" in selected.pin.components
      ? { cpuTransition: previewCpuTransition(paths, catalog, environment) }
      : {}),
    embeddingRuntime:
      "swiftMlx" in selected.pin.components ? "swift-mlx" : "llama-server",
    selectionId: selected.id,
    installedCoreId: selected.pin.recipeId,
    pinnedCoreId: planned.recipeId,
    installedCudaId: selected.cuda?.recipeId ?? null,
    pinnedCudaId: catalog.cuda?.recipeId ?? null,
    executionPolicy: policy,
    runtimeVersion: selected.pin.runtimeVersion,
    message: cudaOutdated
      ? `A CUDA add-on update is available. Stop Koed and run ${releaseInstallCommand} --with-cuda.`
      : coreOutdated
        ? `A native core update is available. Stop Koed and run ${releaseInstallCommand}.`
        : selected.cuda
          ? "The selected CPU core and CUDA add-on are installed."
          : `The selected ${catalog.core.target.platform === "macos" && policy !== "cpu" ? "Metal" : "CPU"} runtime is installed.`
  };
}

// Run short, foreground version probes from the composed selection. No probe opens
// a port or database. Wait for close even when cancellation kills its process group.
async function probeCore(
  root: string,
  signal: AbortSignal,
  pin: NativeCorePin,
  cpuOnly: boolean
): Promise<void> {
  const platform = pin.target.platform;
  const executable =
    "swiftMlx" in pin.components
      ? "mlx/koed-mlx-server"
      : "llama.cpp/llama-server";
  for (const binary of [
    "postgres/bin/postgres",
    "postgres/bin/psql",
    executable
  ]) {
    try {
      await nativeCommand(resolve(root, binary), ["--version"], {
        // First execution of a freshly extracted Mac binary can spend over
        // 10 seconds in OS verification. Keep every probe cancellable.
        ...(platform === "macos" ? { timeoutMs: 45_000 } : {}),
        cwd: root,
        signal,
        env: {
          PATH: "/usr/bin:/bin",
          LANG: "C",
          LC_ALL: "C",
          KOED_LLAMA_SERVER_BACKEND:
            platform === "macos" && !cpuOnly ? "metal" : "cpu"
        }
      });
    } catch (error) {
      throw new Error(
        `Staged native probe failed: ${binary}. ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }
  if (platform === "macos" && !cpuOnly) {
    try {
      const devices = await nativeCommand(
        resolve(root, executable),
        ["--list-devices"],
        {
          cwd: root,
          signal,
          env: {
            PATH: "/usr/bin:/bin",
            LANG: "C",
            LC_ALL: "C",
            KOED_LLAMA_SERVER_BACKEND: "metal",
            LLAMA_ARG_UI: "false"
          }
        }
      );
      if (!/^[ \t]*(?:MTL[0-9]+|Metal[0-9]*):[ \t]+\S/im.test(devices))
        throw new Error("No Metal device was reported.");
    } catch (cause) {
      throw new Error(
        `Staged Metal device discovery failed: ${cause instanceof Error ? cause.message : String(cause)}. Check Metal support and the native runtime, then retry.`,
        { cause }
      );
    }
  }
}

function recordStatus(paths: KoedServerPaths, id: string): string | undefined {
  const cache = resolve(paths.cacheDir, "runtime-release.json");
  const temp = `${cache}.${randomUUID()}.tmp`;
  try {
    assertDirectoryChain(paths.koedHome, paths.cacheDir);
    mkdirSync(paths.cacheDir, { recursive: true, mode: 0o700 });
    const bytes = JSON.stringify({ schemaVersion: 1, selectionId: id });
    if (
      lstatSync(cache, { throwIfNoEntry: false })?.isFile() &&
      readNativeMetadata(cache, 16 * 1024).toString("utf8") === bytes
    )
      return;
    writeFileSync(temp, bytes, {
      flag: "wx",
      mode: 0o600,
      flush: true
    });
    renameSync(temp, cache);
    syncNativeDirectory(paths.cacheDir);
  } catch (error) {
    return `The selection is active. Could not refresh derived status: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* The cache is derived. */
    }
  }
  return undefined;
}

export async function installReleaseRuntime(
  paths: KoedServerPaths,
  options: {
    signal?: AbortSignal;
    progress?: DownloadProgress;
    cuda?: CudaAssetChoice;
    environment?: NodeJS.ProcessEnv;
    desktopRuntimeCapability?: DesktopRuntimeCapability;
    requireModel?: boolean;
    confirmCpuSwitch?: string;
    confirmMlxSwitch?: string;
    confirmEmbeddingSwitch?: SwitchConsent;
    assertConfiguration?: () => Promise<void>;
    phase?: (
      phase: "checking" | "verifying" | "inference" | "activating"
    ) => void;
  } = {}
) {
  assertReleaseHost();
  if (
    process.platform === "darwin" &&
    options.cuda &&
    options.cuda !== "preserve"
  )
    throw new Error(
      "--with-cuda and --without-cuda are not supported on macOS."
    );
  const catalog = getNativeRuntimeCatalog(),
    store = nativeStore(paths),
    owner = options.desktopRuntimeCapability
      ? resolveDesktopRuntimeOwner(
          options.desktopRuntimeCapability,
          paths.koedHome
        )
      : resolveKoedRuntimeOwner();
  const choice = options.cuda ?? "preserve",
    environment = options.environment ?? process.env;
  // No whole-install deadline: a large CUDA download on a slow link is legitimate.
  // Downloads fail after 30 s without data, probes and GPU validation keep their own
  // budgets, and the Operator's signal cancels everything else.
  const signal = options.signal ?? new AbortController().signal;
  const consent = options.confirmEmbeddingSwitch;
  const plan = async (
    reviewed?: Pick<
      Awaited<ReturnType<typeof migrationPlan>>,
      "modelBytes" | "downloadBytes" | "requiredFreeBytes"
    >
  ) => {
    signal.throwIfAborted();
    const currentPolicy = embeddingPolicy(paths, environment);
    assertMacPolicy(catalog.core.target.platform, currentPolicy);
    const selected = consent
      ? readNativeSelectionForSwitch(paths, catalog)
      : readNativeSelection(paths, catalog);
    const switching = options.confirmCpuSwitch !== undefined;
    if (
      (consent &&
        (options.confirmMlxSwitch !== undefined ||
          switching ||
          choice !== "preserve")) ||
      (options.confirmMlxSwitch !== undefined &&
        (switching || choice !== "preserve"))
    )
      throw new MigrationBlocked("Choose one runtime transition.");
    const migration = consent
      ? await embeddingSwitchPlan(
          paths,
          environment,
          catalog,
          selected,
          consent.target,
          reviewed
        )
      : options.confirmMlxSwitch !== undefined
        ? await migrationPlan(paths, environment, catalog, selected, reviewed)
        : undefined;
    const policy = consent
      ? consent.target === "gguf-cpu"
        ? "cpu"
        : "auto"
      : currentPolicy;
    if (
      migration &&
      migration.planId !== (consent?.planId ?? options.confirmMlxSwitch)
    )
      throw new MigrationBlocked(
        "This migration plan changed. Review your memories and model again."
      );
    let cpuPreview;
    if (switching) {
      if (
        !selected ||
        selected.id !== options.confirmCpuSwitch ||
        !("swiftMlx" in selected.pin.components)
      )
        throw new Error(
          "The current Swift MLX selection changed. Review runtime status before confirming the CPU switch."
        );
      if (
        selected.pin.components.postgres.version !==
        catalog.core.components.postgres.version
      )
        throw new Error("CPU transition requires the same PostgreSQL version.");
      cpuPreview = planCpuTransition(paths, catalog, environment);
      if (!cpuPreview.allowed) throw new Error(cpuPreview.reason);
    }
    const pin =
      migration?.target ??
      (switching
        ? catalog.core
        : plannedNativeCore(
            catalog,
            selected?.pin,
            paths,
            environment,
            policy
          ));
    assertMlxTarget(pin, environment, policy);
    if (
      !switching &&
      !migration &&
      selected &&
      "swiftMlx" in selected.pin.components !== "swiftMlx" in pin.components
    )
      throw new Error(
        "Changing the embedding runtime requires a compatible index. The existing runtime was kept."
      );
    if (
      !selected &&
      "swiftMlx" in pin.components &&
      (nativePathExists(
        resolve(postgresDataDirectory(paths, environment), "PG_VERSION")
      ) ||
        nativePathExists(
          resolve(paths.modelsDir, "Qwen3-Embedding-0.6B-Q8_0.gguf")
        ))
    )
      throw new Error(
        "Existing data requires an embedding compatibility check before installing Swift MLX."
      );
    const cuda = chooseCuda(catalog, selected?.cuda ?? null, choice, policy);
    if (
      !switching &&
      !migration &&
      selected &&
      selected.pin.recipeId !== pin.recipeId &&
      compareNativeVersions(pin.runtimeVersion, selected.pin.runtimeVersion) <=
        0
    )
      throw new Error(
        "Refusing a native core downgrade or replacement at the same runtime version."
      );
    assertPostgresDataVersion(
      paths,
      environment,
      pin.components.postgres.major
    );
    return { selected, cuda, policy, pin, migration, cpuPreview };
  };
  const before = await withStoppedRuntime(paths, owner, async () => {
    await options.assertConfiguration?.();
    options.phase?.("checking");
    const { selected, cuda, policy, pin, migration, cpuPreview } = await plan();
    if (!consent && selected && pin.target.platform === "macos")
      settleCpuPreference(paths);
    for (const name of ["core", "selections", ...(cuda ? ["cuda"] : [])]) {
      const dir = resolve(store, name);
      assertDirectoryChain(paths.koedHome, dir);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (
      selected?.pin.recipeId === pin.recipeId &&
      selected.cuda?.recipeId === cuda?.recipeId
    ) {
      if (choice === "with") options.phase?.("inference");
      const validation =
        choice === "with"
          ? await validateStagedCuda(paths, selected.root, environment, {
              signal,
              requireModel: options.requireModel
            })
          : undefined;
      const warning = recordStatus(paths, selected.id);
      return {
        unchanged: true as const,
        result: {
          ok: true,
          provider: "release",
          state: "installed",
          changed: false,
          selectionId: selected.id,
          coreId: pin.recipeId,
          cudaId: cuda?.recipeId ?? null,
          executionPolicy: policy,
          validation,
          downloadedBytes: 0,
          warning,
          message:
            warning ??
            "The selected native runtime is intact. Run koed start when ready."
        }
      };
    }
    // Check the host before downloading whenever the result keeps or adds CUDA,
    // including a core update that preserves a compatible add-on.
    if (cuda)
      await checkCudaHost(signal).catch((error: unknown) => {
        if (signal.aborted) throw error;
        throw preservedCudaFailure(error, choice, policy);
      });
    return {
      unchanged: false as const,
      previousId: selected?.id ?? null,
      migration,
      pin,
      cpuPreview,
      cuda
    };
  });
  if (before.unchanged) return before.result;

  const pin = before.pin;
  const assets: NativePin[] = before.cuda ? [pin, before.cuda] : [pin];
  const missing = assets.filter(
    (asset) => !nativePathExists(payloadRoot(paths, asset))
  );
  if (
    missing.some(
      (asset) =>
        nativeKind(asset) === "cuda" &&
        (choice !== "with" || asset !== catalog.cuda)
    )
  )
    throw new Error(
      "The retained CUDA add-on is missing. Inspect the native store before retrying."
    );
  // The unchanged fast path has already returned. A replacement Swift
  // binary must prove it can run the checkpoint before we move the pointer.
  const targetModel =
    "swiftMlx" in pin.components ? mlxManifest(paths.modelsDir) : undefined;
  const freshMlx = !before.previousId && !!targetModel;
  const upgradingMlx =
    !!targetModel && !!before.previousId && !before.migration;
  const reviewed = before.migration ?? before.cpuPreview;
  const modelBytes =
    reviewed?.modelBytes ??
    (freshMlx &&
    targetModel &&
    (await mlxBundleStatus(targetModel, signal)).state !== "installed"
      ? mlxModelBytes
      : 0);
  const downloadBytes = missing.reduce(
    (n, a) => n + a.archiveBytes,
    modelBytes
  );
  // The runtime cache may change between the audit and staging. Reserve
  // the entire reviewed model cost even if the model has since appeared.
  if (reviewed && downloadBytes > reviewed.downloadBytes)
    throw new MigrationBlocked(
      "This migration plan changed. Review your memories and model again."
    );
  const required = missing.reduce(
    (n, a) => n + a.expandedBytes,
    reserve + downloadBytes
  );
  const disk = statfsSync(store, { bigint: true });
  if (disk.bavail * disk.bsize < BigInt(required))
    throw new Error(
      `Insufficient free space. The install requires ${required} available bytes, including a ${reserve}-byte reserve. Retained payloads are already counted as used space.`
    );
  const staging = mkdtempSync(resolve(store, ".stage-"));
  try {
    const staged = new Map<NativePin, string>();
    let downloaded = 0;
    for (const asset of missing) {
      staged.set(
        asset,
        await stageNativeAsset(asset, staging, signal, (event) =>
          options.progress?.({
            ...event,
            transferredBytes: downloaded + event.transferredBytes,
            totalBytes: reviewed?.downloadBytes ?? downloadBytes
          })
        )
      );
      downloaded += asset.archiveBytes;
    }
    if (targetModel && modelBytes) {
      const result = await installMlxBundle(targetModel, {
        signal,
        onProgress: (event) => {
          if (event.phase === "downloading")
            options.progress?.({
              phase: "mlx-model",
              transferredBytes: downloaded + (event.completedBytes ?? 0),
              totalBytes: downloadBytes
            });
        }
      });
      if (!result.ok)
        throw new MigrationBlocked(
          "The MLX checkpoint could not be installed."
        );
    }
    const ggufTarget =
      !!before.cpuPreview ||
      (consent !== undefined && consent.target !== "mlx-metal");
    if (ggufTarget && modelBytes === ggufModelBytes)
      await ensureCpuModel(paths, signal, (event) =>
        options.progress?.({
          ...event,
          transferredBytes: downloaded + event.transferredBytes,
          totalBytes: reviewed?.downloadBytes ?? event.totalBytes
        })
      );
    return await withStoppedRuntime(paths, owner, async () => {
      await options.assertConfiguration?.();
      const {
        selected,
        cuda,
        policy,
        pin: confirmedPin
      } = await plan(before.migration);
      if (
        confirmedPin.recipeId !== pin.recipeId ||
        (selected?.id ?? null) !== before.previousId ||
        before.cuda?.recipeId !== cuda?.recipeId
      )
        throw new Error(
          "Another installer changed the selection. Inspect runtime status and retry."
        );
      for (const [asset, source] of staged) {
        const dest = payloadRoot(paths, asset);
        assertDirectoryChain(paths.koedHome, dest);
        if (!nativePathExists(dest)) {
          renameSync(source, dest);
          syncNativeDirectory(dirname(dest));
        }
      }
      const next = composeNativeSelection(
        paths,
        pin,
        staging,
        catalog,
        cuda,
        before.migration?.localRetrieval ?? selected?.localRetrieval
      );
      options.phase?.("verifying");
      await probeCore(
        next.root,
        signal,
        pin,
        !!options.confirmCpuSwitch || policy === "cpu"
      );
      if (targetModel) {
        options.phase?.("inference");
        if ((await mlxBundleStatus(targetModel, signal)).state !== "installed")
          throw new MigrationBlocked("The MLX checkpoint failed verification.");
        try {
          await validateMlxInference(next.root, targetModel.modelPath, signal);
        } catch (cause) {
          signal.throwIfAborted();
          throw new MigrationBlocked(
            upgradingMlx
              ? "Koed couldn’t verify the MLX update. The previous version is still selected."
              : freshMlx
                ? "Koed couldn’t verify MLX on this Mac. Retry setup or choose CPU processing."
                : "Koed couldn’t run MLX on this Mac. You’re still using GGUF.",
            { cause }
          );
        }
      }
      if (ggufTarget) {
        options.phase?.("inference");
        const verifiedModel = verifyCpuModel(paths);
        if (!verifiedModel)
          throw new MigrationBlocked(
            "The GGUF model is missing. Review the download before switching."
          );
        try {
          if (consent?.target === "gguf-metal")
            await validateMacGguf(next.root, verifiedModel, signal, "metal");
          else await validateMacCpu(next.root, verifiedModel, signal);
        } catch (cause) {
          signal.throwIfAborted();
          if (!consent) throw cause;
          const backend = consent.target === "gguf-metal" ? "Metal" : "CPU";
          throw new MigrationBlocked(
            `Koed couldn’t run GGUF on ${backend}. Your MLX setup has been kept.`,
            { cause }
          );
        }
      }
      if (cuda) options.phase?.("inference");
      const validation = cuda
        ? await validateStagedCuda(paths, next.root, environment, {
            signal,
            requireModel: options.requireModel
          }).catch((error: unknown) => {
            if (signal.aborted) throw error;
            throw preservedCudaFailure(error, choice, policy);
          })
        : targetModel
          ? {
              ok: true as const,
              scope: "inference" as const,
              message: "Verified Swift MLX inference on Metal."
            }
          : undefined;
      signal.throwIfAborted();
      options.phase?.("activating");
      signal.throwIfAborted();
      if (freshMlx) {
        // A failed probe, new Operator override or newly populated home must
        // never commit a different runtime after the download was approved.
        await options.assertConfiguration?.();
        const latest = await plan();
        signal.throwIfAborted();
        if (latest.selected || latest.pin.recipeId !== pin.recipeId)
          throw new Error(
            "MLX eligibility changed. Check the runtime and retry setup."
          );
      }
      if ((targetModel || ggufTarget) && selected) {
        await options.assertConfiguration?.();
        await plan(before.migration);
        signal.throwIfAborted();
        // A recovered preference marker is part of the reviewed config revision.
        // Fold it into the file only after the last revision check, still under
        // stopped-runtime ownership and before staging the next marker.
        if (consent) settleCpuPreference(paths);
        // The pointer commits the runtime, receipt and requested preference.
        if (options.confirmCpuSwitch || consent?.target === "gguf-cpu")
          stageCpuPreference(paths, next.id);
        else if (consent) stageAutoPreference(paths, next.id);
        try {
          activateNativeSelection(paths, next.id);
          settleCpuPreference(paths);
        } catch (error) {
          if (currentNativeId(paths) === next.id)
            activateNativeSelection(paths, selected.id);
          throw error;
        }
      } else activateNativeSelection(paths, next.id);
      const warning = recordStatus(paths, next.id);
      const dropped = choice === "preserve" && selected?.cuda && !cuda;
      const message = upgradingMlx
        ? "Verified the updated Swift MLX runtime on Metal. Run koed start when ready."
        : freshMlx
          ? "Verified Swift MLX and the embedding model on Metal. Run koed start when ready."
          : targetModel
            ? "Verified MLX on Metal. Existing GGUF memories are searchable without re-embedding. Run koed start when ready."
            : consent?.target === "gguf-metal"
              ? "Verified GGUF on Metal. Existing memories remain searchable. Run koed start when ready."
              : ggufTarget
                ? "Verified llama-server and GGUF on CPU. Run koed start when ready."
                : dropped
                  ? `CPU runtime selected. The prior CUDA add-on is incompatible; run ${releaseInstallCommand} --with-cuda for a compatible pair. Run koed start when ready.`
                  : `${cuda ? "CPU core and CUDA add-on" : pin.target.platform === "macos" && policy !== "cpu" ? "Metal runtime" : "CPU runtime"} installed. Run koed start when ready.`;
      return {
        ok: true,
        provider: "release",
        state: "installed",
        changed: true,
        selectionId: next.id,
        coreId: pin.recipeId,
        cudaId: cuda?.recipeId ?? null,
        executionPolicy: options.confirmCpuSwitch ? "cpu" : policy,
        validation,
        downloadedBytes: reviewed?.downloadBytes ?? downloadBytes,
        expandedBytes: assets.reduce((n, a) => n + a.expandedBytes, 0),
        requiredFreeBytes: before.cpuPreview?.requiredFreeBytes ?? required,
        warning,
        message: warning ?? message
      };
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function assertPostgresDataVersion(
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  major: number
): void {
  const file = resolve(postgresDataDirectory(paths, environment), "PG_VERSION");
  if (
    nativePathExists(file) &&
    readNativeMetadata(file, 32).toString("utf8").trim() !== String(major)
  ) {
    throw new Error(
      "Postgres data requires another major version. Database upgrades are outside runtime installation."
    );
  }
}

export function resolveSelectedCoreForStart(
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv = process.env,
  useSelectedLlama = true,
  onAdmission?: (
    selection: NonNullable<ReturnType<typeof readNativeSelection>>
  ) => void
): string | undefined {
  try {
    const id = currentNativeId(paths);
    if (!id) {
      // A dangling fixed entry link indicates an interrupted first install.
      for (const name of ["postgres", "llama.cpp", "mlx"]) {
        const entry = resolve(paths.koedHome, "runtime", name);
        if (
          lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink() &&
          readlinkSync(entry) === `native/current/${name}`
        )
          throw new Error("Incomplete native selection.");
      }
      return undefined;
    }
    assertReleaseHost();
    const catalog = getNativeRuntimeCatalog(),
      selected = readNativeSelection(paths, catalog)!;
    assertStartableCore(selected.pin, catalog);
    const policy = useSelectedLlama
      ? embeddingPolicy(paths, environment)
      : null;
    if (policy) assertMacPolicy(catalog.core.target.platform, policy);
    if ("swiftMlx" in selected.pin.components && !useSelectedLlama)
      throw new Error(
        "Cannot use a llama-server override with the selected MLX checkpoint."
      );
    assertMlxTarget(selected.pin, environment, policy ?? "auto");
    if (useSelectedLlama && policy === "cuda" && !selected.cuda)
      throw new Error(
        "The forced CUDA policy requires a selected CUDA add-on."
      );
    onAdmission?.(selected);
    return selected.root;
  } catch (cause) {
    if (
      cause instanceof MacCudaPolicyError ||
      cause instanceof NativeSelectionPolicyError ||
      cause instanceof NativeSelectionTargetError
    )
      throw cause;
    const command =
      environment.KOED_EMBEDDING_ACCELERATION?.trim().toLowerCase() === "cuda"
        ? releaseInstallCommand + " --with-cuda"
        : releaseInstallCommand;
    throw new Error(
      `Cannot start the release-managed native runtime: ${cause instanceof Error ? cause.message : String(cause)}. Stop Koed, inspect runtime status, and run ${command}.`,
      { cause }
    );
  }
}

// Only execute the admitted selection. macOS validation never takes a path
// to a caller-supplied binary and never installs a model as a side effect.
export async function validateInstalledMacRuntime(
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal
) {
  const root = resolveSelectedCoreForStart(paths, environment);
  const selected = readNativeSelection(paths, getNativeRuntimeCatalog());
  if (!root || !selected)
    throw new Error("Install a verified release runtime before validation.");
  if (environment.KOED_EMBEDDING_LLAMA_SERVER_BIN?.trim())
    throw new Error(
      "Release validation cannot verify an Operator binary override."
    );
  const executionPolicy = embeddingPolicy(paths, environment);
  const { collectLocalModelStatus } = await import("./local-models-runtime.js");
  const status = await collectLocalModelStatus(
    paths,
    "embedding",
    environment,
    signal
  );
  if (status.state !== "installed")
    throw new Error([status.message, status.action].filter(Boolean).join(" "));
  const mlx = "swiftMlx" in selected.pin.components;
  if (mlx !== Boolean(status.manifest.bundle))
    throw new Error(
      "Installed model format does not match the selected runtime."
    );
  const result = {
    ok: true,
    executionPolicy,
    runtimeVersion: selected.pin.runtimeVersion,
    artifactHash: status.sha256
  };
  if (!mlx) {
    const backend = executionPolicy === "cpu" ? "cpu" : "metal";
    await validateMacGguf(
      root,
      realpathSync(status.modelPath),
      signal,
      backend,
      environment.KOED_EMBEDDING_DEVICE?.trim()
    );
    return {
      ...result,
      embeddingRuntime: "llama-server",
      backend,
      message: `Verified the installed GGUF model and llama-server ${backend === "cpu" ? "CPU" : "Metal"} inference.`
    };
  }
  await validateMlxInference(root, status.modelPath, signal);
  return {
    ...result,
    embeddingRuntime: "swift-mlx",
    backend: "metal",
    message: "Verified the installed Swift MLX checkpoint and Metal inference."
  };
}

async function validateMlxInference(
  root: string,
  modelPath: string,
  signal: AbortSignal
) {
  const output = await nativeCommand(
    resolve(root, "mlx/koed-mlx-server"),
    ["--validate", realpathSync(modelPath)],
    {
      timeoutMs: 45_000,
      cwd: root,
      signal,
      env: { PATH: "/usr/bin:/bin", LANG: "C" }
    }
  );
  if (!output.split(/\r?\n/).includes("Swift MLX Metal inference verified"))
    throw new Error("Swift MLX Metal inference could not be verified.");
}

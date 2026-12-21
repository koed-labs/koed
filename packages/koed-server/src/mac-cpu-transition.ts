import {
  mkdirSync,
  readdirSync,
  statfsSync,
  linkSync,
  rmSync,
  mkdtempSync
} from "node:fs";
import { resolve } from "node:path";
import {
  embeddingArtifactEnvKeys,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import { assertDirectoryChain } from "./generation-lifecycle.js";
import { fetchBounded, type DownloadProgress } from "./bounded-download.js";
import { resolveKoedServerConfig } from "./config.js";
import {
  nativePathExists,
  payloadRoot,
  readNativeSelection
} from "./native-selection.js";
import { nativeFileDigest } from "./native-payload-admission.js";
import type { NativeRuntimeCatalog } from "./native-runtime-catalog.js";
import type { KoedServerPaths } from "./paths.js";

const gguf = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
export const ggufModelBytes = 639_150_592;
const filename = "Qwen3-Embedding-0.6B-Q8_0.gguf";
const asset = (paths: KoedServerPaths) => resolve(paths.modelsDir, filename);

export function previewCpuTransition(
  paths: KoedServerPaths,
  catalog: NativeRuntimeCatalog,
  environment: NodeJS.ProcessEnv
) {
  const { allowed, downloadBytes, requiredFreeBytes, reason } =
    planCpuTransition(paths, catalog, environment);
  return { allowed, downloadBytes, requiredFreeBytes, reason };
}

export function planCpuTransition(
  paths: KoedServerPaths,
  catalog: NativeRuntimeCatalog,
  environment: NodeJS.ProcessEnv
) {
  const config = resolveKoedServerConfig(paths, environment, { strict: true });
  const core = catalog.core;
  const needsCore = !nativePathExists(payloadRoot(paths, core));
  const modelBytes = nativePathExists(asset(paths)) ? 0 : ggufModelBytes;
  const downloadBytes = (needsCore ? core.archiveBytes : 0) + modelBytes;
  const requiredFreeBytes =
    downloadBytes + (needsCore ? core.expandedBytes : 0) + 128 * 1024 * 1024;
  const disk = statfsSync(paths.koedHome);
  const blocked = (reason: string) => ({
    allowed: false,
    modelBytes,
    downloadBytes,
    requiredFreeBytes,
    reason
  });
  if (core.target.platform !== "macos" || !("llamaCpp" in core.components))
    return blocked("This release has no reviewed macOS llama-server package.");
  if (
    config.dependencyMode === "external" ||
    (environment.KOED_POSTGRES_DATA_DIR?.trim() &&
      resolve(environment.KOED_POSTGRES_DATA_DIR) !== paths.postgresDataDir) ||
    paths.modelsDir !== resolve(paths.koedHome, "models") ||
    [
      "KOED_HARDWARE_ACCELERATION",
      "KOED_EMBEDDING_ACCELERATION",
      "PRIVACY_RUNTIME_PROVIDER",
      "KOED_EMBEDDING_MODEL_PATH",
      "KOED_EMBEDDING_MODEL_URL",
      ...embeddingArtifactEnvKeys,
      "KOED_EMBEDDING_LLAMA_SERVER_BIN",
      "KOED_EMBEDDING_DEVICE",
      "LLAMA_SERVER_BINARY",
      "EMBEDDING_LLAMA_SERVER_BINARY",
      "MODEL_KEY",
      "EMBEDDING_MODEL_KEY",
      "EMBEDDING_MODEL"
    ].some((key) => environment[key]?.trim())
  )
    return blocked(
      "The Operator controls this configuration. Keep the current runtime."
    );
  // This legacy CPU path only admits empty homes. A database can contain
  // queued embeddings or device-sync work even when a vector count is zero.
  assertDirectoryChain(paths.koedHome, paths.postgresDataDir);
  if (
    nativePathExists(paths.lastVerificationPath) ||
    (nativePathExists(paths.postgresDataDir) &&
      readdirSync(paths.postgresDataDir).length > 0)
  )
    return blocked(
      "You cannot switch to CPU processing with your existing database."
    );
  if (readNativeSelection(paths, catalog)?.localRetrieval)
    return blocked(
      "This setup requires a reviewed GGUF switch before using CPU."
    );
  if (disk.bavail * disk.bsize < requiredFreeBytes)
    return blocked("Free more disk space before switching to CPU.");
  return {
    allowed: true,
    modelBytes,
    downloadBytes,
    requiredFreeBytes,
    reason:
      "CPU uses llama-server and GGUF. No existing index will be converted. Returning to automatic processing keeps GGUF."
  };
}

function verifyGgufFile(file: string) {
  if (nativeFileDigest(file, ggufModelBytes) !== gguf.defaultArtifactSha256)
    throw new Error("GGUF checksum mismatch. The current selection was kept.");
}

export function verifyCpuModel(paths: KoedServerPaths) {
  assertDirectoryChain(paths.koedHome, paths.modelsDir);
  const path = asset(paths);
  if (!nativePathExists(path)) return null;
  verifyGgufFile(path);
  return path;
}

export async function ensureCpuModel(
  paths: KoedServerPaths,
  signal: AbortSignal,
  progress?: DownloadProgress
) {
  const directory = paths.modelsDir;
  assertDirectoryChain(paths.koedHome, directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = asset(paths);
  if (!nativePathExists(path)) {
    const staging = mkdtempSync(resolve(directory, ".cpu-"));
    const temp = resolve(staging, filename);
    try {
      await fetchBounded(
        gguf.artifact,
        temp,
        ggufModelBytes,
        signal,
        progress,
        false
      );
      verifyGgufFile(temp);
      signal.throwIfAborted();
      // Never replace a model published concurrently or a custom file.
      linkSync(temp, path);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  verifyGgufFile(path);
}

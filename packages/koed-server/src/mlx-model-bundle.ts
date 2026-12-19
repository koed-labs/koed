import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readlink,
  rename,
  rm,
  statfs,
  symlink
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  mlxCheckpoint,
  mlxCheckpointHash,
  mlxModelConfig,
  verifyMlxCheckpoint
} from "@koed-labs/shared";
import type {
  LocalModelInstallDependencies,
  LocalModelInstallResult,
  LocalModelManifest,
  LocalModelStatus
} from "./local-models-runtime.js";

const bytes = mlxCheckpoint.files.reduce(
  (total, file) => total + file.bytes,
  0
);
export { bytes as mlxModelBytes };
const prefix = `.mlx-${mlxCheckpointHash}-`;

export function mlxManifest(modelsDir: string): LocalModelManifest {
  return {
    kind: "embedding",
    key: mlxModelConfig.key,
    filename: mlxModelConfig.key,
    modelPath: join(modelsDir, mlxModelConfig.key),
    urlEnv: "KOED_EMBEDDING_MODEL_URL",
    sha256Env: "KOED_EMBEDDING_MODEL_SHA256",
    pathEnv: "KOED_EMBEDDING_MODEL_PATH",
    url: mlxModelConfig.artifact,
    sha256: mlxCheckpointHash,
    defaultUrl: mlxModelConfig.artifact,
    defaultSha256: mlxCheckpointHash,
    bundle: mlxCheckpoint
  };
}

async function generationDirectory(modelPath: string) {
  const target = await readlink(modelPath);
  if (
    !target.startsWith(prefix) ||
    basename(target) !== target ||
    !(await lstat(join(dirname(modelPath), target))).isDirectory()
  )
    throw new Error("Invalid MLX generation.");
  return join(dirname(modelPath), target);
}

// Passive diagnostics and startup preflight never certify the weights. Check
// structure without reading 644 MB on every poll. The service verifies every
// digest before launching the child, including on idle wake.
export async function mlxLayoutIssue(modelsDir: string) {
  try {
    const directory = await generationDirectory(
      mlxManifest(modelsDir).modelPath
    );
    for (const file of mlxCheckpoint.files) {
      const entry = await lstat(join(directory, file.name));
      if (!entry.isFile() || entry.size !== file.bytes)
        throw new Error("Invalid MLX file.");
    }
    return null;
  } catch {
    return {
      message: "The installed Swift MLX checkpoint is missing or incomplete.",
      action:
        "Run koed models install --kind embedding to repair the MLX bundle."
    };
  }
}

export async function mlxBundleStatus(
  manifest: LocalModelManifest,
  signal?: AbortSignal
): Promise<LocalModelStatus> {
  const { modelPath } = manifest;
  const action =
    "Run koed models install --kind embedding to repair the MLX bundle.";
  const link = await lstat(modelPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!link)
    return {
      manifest,
      modelPath,
      state: "missing",
      message: "MLX checkpoint is not installed.",
      action
    };
  try {
    await verifyMlxCheckpoint(await generationDirectory(modelPath), signal);
    return {
      manifest,
      modelPath,
      state: "installed",
      sizeBytes: bytes,
      sha256: mlxCheckpointHash,
      message: "MLX weights, configuration and tokenizer verified."
    };
  } catch {
    signal?.throwIfAborted();
    return {
      manifest,
      modelPath,
      state: "checksum_mismatch",
      message: "The MLX checkpoint is incomplete or has changed.",
      action
    };
  }
}

export async function installMlxBundle(
  manifest: LocalModelManifest,
  {
    fetch: fetcher = globalThis.fetch,
    onProgress,
    signal
  }: LocalModelInstallDependencies
): Promise<LocalModelInstallResult> {
  signal?.throwIfAborted();
  const status = await mlxBundleStatus(manifest, signal);
  if (status.state === "installed") {
    onProgress?.({
      phase: "complete",
      completedBytes: bytes,
      totalBytes: bytes
    });
    return { ...status, ok: true };
  }
  const parent = dirname(manifest.modelPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const space = await statfs(parent);
  if (space.bavail * space.bsize < bytes)
    throw new Error(
      `MLX requires ${bytes} free bytes for a verified installation.`
    );
  const directory = await mkdtemp(join(parent, prefix));
  const link = join(parent, `.activate-${randomUUID()}`);
  let active = false;
  let completedBytes = 0;
  try {
    onProgress?.({ phase: "downloading", completedBytes, totalBytes: bytes });
    for (const file of mlxCheckpoint.files) {
      signal?.throwIfAborted();
      const response = await fetcher(
        `${mlxModelConfig.artifact}/${file.name}`,
        { signal }
      );
      if (
        !response.ok ||
        !response.body ||
        (response.url && !response.url.startsWith("https://"))
      ) {
        await response.body?.cancel();
        throw new Error(
          `MLX download failed for ${file.name} (HTTP ${response.status}).`
        );
      }
      let received = 0;
      await pipeline(
        Readable.fromWeb(
          response.body as import("node:stream/web").ReadableStream
        ),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            received += chunk.length;
            if (received > file.bytes)
              return callback(
                new Error(`MLX file exceeds pinned size: ${file.name}`)
              );
            completedBytes += chunk.length;
            onProgress?.({
              phase: "downloading",
              completedBytes,
              totalBytes: bytes
            });
            callback(null, chunk);
          }
        }),
        createWriteStream(join(directory, file.name), {
          flags: "wx",
          mode: 0o600
        }),
        { signal }
      );
      if (received !== file.bytes)
        throw new Error(`Incomplete MLX download: ${file.name}`);
    }
    onProgress?.({ phase: "verifying", completedBytes, totalBytes: bytes });
    await verifyMlxCheckpoint(directory, signal);
    // Each installer owns a private generation. Readers see either complete
    // generation, even when two installs finish at the same time.
    await symlink(basename(directory), link);
    signal?.throwIfAborted();
    await rename(link, manifest.modelPath);
    active = true;
    onProgress?.({ phase: "complete", completedBytes, totalBytes: bytes });
    return {
      manifest,
      modelPath: manifest.modelPath,
      ok: true,
      state: "installed",
      sha256: mlxCheckpointHash,
      sizeBytes: bytes,
      message: "MLX checkpoint installed and verified."
    };
  } finally {
    if (!active) {
      await rm(link, { force: true });
      await rm(directory, { recursive: true, force: true });
    }
  }
}

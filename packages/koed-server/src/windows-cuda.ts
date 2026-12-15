import { createHash } from "node:crypto";
import { constants, createReadStream, lstatSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveKoedRuntimeOwner } from "./app-runtime.js";
import { fetchBounded } from "./bounded-download.js";
import { resolveDesktopRuntimeOwner } from "./desktop-runtime-capability.js";
import {
  assertDirectoryChain,
  withStoppedRuntime
} from "./generation-lifecycle.js";
import { resolveLocalEmbeddingRuntimePaths } from "./local-embedding-runtime.js";
import { nativeCommand } from "./native-validation-process.js";
import { nvidiaProbeContext } from "./nvidia-smi.js";
import type { KoedServerPaths } from "./paths.js";
import type { installReleaseRuntime } from "./runtime-release.js";
import { validateStagedCuda } from "./runtime-release-validation.js";

const release =
  "https://github.com/ggml-org/llama.cpp/releases/download/b10514/";
const archives = [
  {
    name: "llama-b10514-bin-win-cuda-12.4-x64.zip",
    bytes: 250892303,
    digest: "876cab8d3f169765a5c87ac4cdb77228178d7cfe1c6810ee79f86e244b54e867",
    files: [
      "ggml.dll",
      "ggml-base.dll",
      "ggml-cpu-*.dll",
      "ggml-cuda.dll",
      "llama-server.exe",
      "llama-server-impl.dll",
      "llama-common.dll",
      "llama.dll",
      "mtmd.dll",
      "libomp140.x86_64.dll"
    ]
  },
  {
    name: "cudart-llama-bin-win-cuda-12.4-x64.zip",
    bytes: 391443627,
    digest: "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
    files: ["cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"]
  }
];
export const windowsCudaId =
  "eb2cc037a5822c6cdde1c205eaeff975df9d27c7d6a697f63ddae44ebec17d13";
const expandedBytes = 1154771616;
export const windowsCudaDownload = archives.reduce(
  (sum, pin) => sum + pin.bytes,
  0
);
export const windowsCudaSpace =
  windowsCudaDownload + expandedBytes + 128 * 1024 * 1024;
export const windowsCudaRoot = (paths: KoedServerPaths) =>
  join(paths.koedHome, "runtime", "cuda", windowsCudaId);

// Hash a flat, sorted inventory including every app-local DLL. Stream it so
// verification never needs to buffer the CUDA runtime in Electron's heap.
async function digest(
  root: string,
  names: string[],
  expectedBytes: number,
  signal?: AbortSignal
) {
  const hash = createHash("sha256");
  let total = 0;
  for (const name of names) {
    const file = join(root, name);
    const stat = lstatSync(file);
    total += stat.size;
    if (!stat.isFile() || stat.nlink !== 1 || total > expectedBytes)
      throw new Error("Unexpected CUDA payload entry.");
    if (names.length !== 1) hash.update(name + "\0" + stat.size + "\0");
    for await (const chunk of createReadStream(file, {
      signal,
      highWaterMark: 1024 * 1024
    }))
      hash.update(chunk as Buffer);
  }
  if (total !== expectedBytes) throw new Error("CUDA payload size mismatch.");
  return hash.digest("hex");
}

export async function verifyWindowsCuda(
  paths: KoedServerPaths,
  root = windowsCudaRoot(paths),
  signal?: AbortSignal
) {
  assertDirectoryChain(paths.koedHome, root);
  const files = readdirSync(root).sort();
  if ((await digest(root, files, expandedBytes, signal)) !== windowsCudaId)
    throw new Error("Windows CUDA inventory mismatch.");
  return join(root, "llama-server.exe");
}

export async function stageWindowsCuda(
  staging: string,
  cpu: string,
  signal: AbortSignal,
  progress?: Parameters<typeof fetchBounded>[4]
) {
  const payload = join(staging, "payload");
  await mkdir(payload);
  const context = nvidiaProbeContext("win32", signal);
  let completed = 0;
  for (const pin of archives) {
    const archive = join(staging, pin.name);
    await fetchBounded(
      release + pin.name,
      archive,
      pin.bytes,
      signal,
      (event) =>
        progress?.({
          ...event,
          transferredBytes: completed + event.transferredBytes,
          totalBytes: windowsCudaDownload
        }),
      false
    );
    if ((await digest(staging, [pin.name], pin.bytes, signal)) !== pin.digest)
      throw new Error("Windows CUDA archive digest mismatch.");
    await nativeCommand(
      join(context.cwd, "tar.exe"),
      ["-xf", archive, "-C", payload, ...pin.files],
      context,
      120_000
    );
    completed += pin.bytes;
  }
  for (const dll of ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"])
    await copyFile(
      join(dirname(cpu), dll),
      join(payload, dll),
      constants.COPYFILE_EXCL
    );
  return payload;
}

export async function installWindowsCuda(
  paths: KoedServerPaths,
  options: NonNullable<Parameters<typeof installReleaseRuntime>[1]>
) {
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    options.cuda !== "with"
  )
    throw new Error("Unsupported Windows CUDA installation.");
  const environment = options.environment ?? process.env;
  const owner = options.desktopRuntimeCapability
    ? resolveDesktopRuntimeOwner(
        options.desktopRuntimeCapability,
        paths.koedHome
      )
    : resolveKoedRuntimeOwner();
  const signal = options.signal ?? new AbortController().signal;
  const target = windowsCudaRoot(paths);
  const cpu = resolveLocalEmbeddingRuntimePaths(
    paths,
    environment
  ).llamaServerBin;
  const check = async () => {
    signal.throwIfAborted();
    await options.assertConfiguration?.();
    assertDirectoryChain(paths.koedHome, target);
    return !!lstatSync(target, { throwIfNoEntry: false });
  };
  options.phase?.("checking");
  const installed = await withStoppedRuntime(paths, owner, check);
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const staging = installed ? null : await mkdtemp(join(parent, ".stage-"));
  try {
    const payload = staging
      ? await stageWindowsCuda(staging, cpu, signal, options.progress)
      : target;
    return await withStoppedRuntime(paths, owner, async () => {
      if ((await check()) !== installed)
        throw new Error("CUDA selection changed.");
      options.phase?.("verifying");
      const cuda = await verifyWindowsCuda(paths, payload, signal);
      options.phase?.("inference");
      const validation = await validateStagedCuda(paths, payload, environment, {
        signal,
        requireModel: true,
        windowsBinaries: { cpu, cuda }
      });
      if (validation.scope !== "inference")
        throw new Error("CUDA inference verification failed.");
      await options.assertConfiguration?.();
      signal.throwIfAborted();
      if (staging) {
        options.phase?.("activating");
        await rename(payload, target);
      }
      return { validation, changed: !installed };
    });
  } finally {
    if (staging)
      await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

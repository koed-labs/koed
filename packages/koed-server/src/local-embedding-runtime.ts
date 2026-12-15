import { existsSync } from "node:fs";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { dirname, resolve } from "node:path";
import type { KoedServerComponentStatus } from "./types.js";
import type { KoedServerPaths } from "./paths.js";
import { resolveKoedAppRuntime } from "./app-runtime.js";
import type { KoedAppRuntime } from "./app-runtime.js";
import {
  canUseSourceCheckoutFallback,
  isRuntimeExecutable,
  resolvePackagedKoedRuntimeRoot,
  type RuntimeArtifactSource
} from "./runtime-artifact-source.js";

type SpawnLike = (
  command: string,
  args: string[],
  options?: Parameters<typeof nodeSpawn>[2]
) => ChildProcess;

export interface LocalEmbeddingRuntimePaths {
  appDir: string;
  serviceEntry: string;
  llamaServerBin: string;
  artifactSource: RuntimeArtifactSource;
  artifactSources: {
    service: RuntimeArtifactSource;
    llamaServer: RuntimeArtifactSource;
  };
  host: string;
  port: string;
  healthUrl: string;
}

export interface LocalEmbeddingRuntimeStatus extends KoedServerComponentStatus {
  runtime: "native-embedding";
  paths: LocalEmbeddingRuntimePaths;
}

export interface LocalEmbeddingRuntimeStartResult {
  ok: boolean;
  status: LocalEmbeddingRuntimeStatus;
  env: NodeJS.ProcessEnv;
  process?: ChildProcess;
}

export interface LocalEmbeddingRuntimeDependencies {
  existsSync?: typeof existsSync;
  spawn?: SpawnLike;
  fetch?: typeof fetch;
  appRuntime?: KoedAppRuntime;
}

const DOCKER_LLAMA_SERVER_BINARY = "/opt/llama.cpp/llama-server";

const trim = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

export const nativeLlamaServerOverride = (
  environment: NodeJS.ProcessEnv
): string | undefined => {
  const koedOverride = trim(environment.KOED_EMBEDDING_LLAMA_SERVER_BIN);
  if (koedOverride) {
    return koedOverride;
  }
  for (const value of [
    trim(environment.LLAMA_SERVER_BINARY),
    trim(environment.EMBEDDING_LLAMA_SERVER_BINARY)
  ]) {
    if (value && value !== DOCKER_LLAMA_SERVER_BINARY) {
      return value;
    }
  }
  return undefined;
};

const chooseRuntimePath = (
  candidates: Array<{ path: string; artifactSource: RuntimeArtifactSource }>,
  defaultPath: string,
  defaultSource: RuntimeArtifactSource,
  exists: typeof existsSync = existsSync
): { path: string; artifactSource: RuntimeArtifactSource } => {
  for (const candidate of candidates) {
    if (exists(candidate.path)) {
      return candidate;
    }
  }
  return { path: defaultPath, artifactSource: defaultSource };
};

const combinedArtifactSource = (
  sources: RuntimeArtifactSource[]
): RuntimeArtifactSource =>
  sources.every((source) => source === sources[0])
    ? sources[0]!
    : "explicit-override";

export const resolveLocalEmbeddingRuntimePaths = (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv = process.env,
  exists: typeof existsSync = existsSync,
  selectedRuntime?: KoedAppRuntime,
  platform: NodeJS.Platform = process.platform
): LocalEmbeddingRuntimePaths => {
  const koedRuntimeAppDir = resolve(
    paths.koedHome,
    "runtime",
    "embedding-service"
  );
  const repoAppDir = resolve(paths.repoRoot, "apps", "embedding-service");
  const appRuntime =
    selectedRuntime ?? resolveKoedAppRuntime(paths, environment, exists);
  const packagedRuntimeRoot = resolvePackagedKoedRuntimeRoot(environment);
  const packagedAppDir = packagedRuntimeRoot
    ? resolve(packagedRuntimeRoot, "embedding-service")
    : undefined;
  const service = chooseRuntimePath(
    appRuntime.kind === "packaged"
      ? [
          {
            path: appRuntime.embeddingServiceEntry,
            artifactSource: appRuntime.artifactSource
          }
        ]
      : [
          {
            path: appRuntime.embeddingServiceEntry,
            artifactSource: appRuntime.artifactSource
          },
          {
            path: resolve(koedRuntimeAppDir, "dist", "index.js"),
            artifactSource: "koed-home-runtime" as const
          },
          ...(packagedAppDir
            ? [
                {
                  path: resolve(packagedAppDir, "dist", "index.js"),
                  artifactSource: "packaged-resource" as const
                }
              ]
            : []),
          ...(canUseSourceCheckoutFallback(environment)
            ? [
                {
                  path: resolve(repoAppDir, "dist", "index.js"),
                  artifactSource: "source-checkout" as const
                }
              ]
            : [])
        ],
    appRuntime.kind === "packaged"
      ? appRuntime.embeddingServiceEntry
      : resolve(koedRuntimeAppDir, "dist", "index.js"),
    appRuntime.kind === "packaged"
      ? appRuntime.artifactSource
      : "koed-home-runtime",
    exists
  );
  const serviceEntry = resolve(service.path);
  const appDir = dirname(dirname(serviceEntry));
  const host = trim(environment.KOED_EMBEDDING_HOST) ?? "127.0.0.1";
  const port =
    trim(environment.KOED_EMBEDDING_PORT) ??
    trim(environment.EMBEDDING_SERVICE_HOST_PORT) ??
    "3800";
  const llamaServerName =
    platform === "win32" ? "llama-server.exe" : "llama-server";
  const koedRuntimeLlamaServer = resolve(
    paths.nativeSelectionRoot ?? resolve(paths.koedHome, "runtime"),
    "llama.cpp",
    llamaServerName
  );
  const packagedLlamaServer = packagedRuntimeRoot
    ? resolve(packagedRuntimeRoot, "llama.cpp", llamaServerName)
    : undefined;
  const vendorLlamaServer = resolve(
    paths.repoRoot,
    "vendor",
    "llama.cpp",
    llamaServerName
  );
  const llamaOverride = nativeLlamaServerOverride(environment);
  const llama = llamaOverride
    ? {
        path: resolve(llamaOverride),
        artifactSource: "explicit-override" as const
      }
    : paths.nativeSelectionRoot
      ? {
          path: koedRuntimeLlamaServer,
          artifactSource: "koed-home-runtime" as const
        }
      : chooseRuntimePath(
          [
            {
              path: koedRuntimeLlamaServer,
              artifactSource: "koed-home-runtime" as const
            },
            ...(packagedLlamaServer
              ? [
                  {
                    path: packagedLlamaServer,
                    artifactSource: "packaged-resource" as const
                  }
                ]
              : []),
            ...(canUseSourceCheckoutFallback(environment)
              ? [
                  {
                    path: vendorLlamaServer,
                    artifactSource: "source-checkout" as const
                  }
                ]
              : [])
          ],
          koedRuntimeLlamaServer,
          "koed-home-runtime",
          exists
        );
  const llamaServerBin = resolve(llama.path);
  return {
    appDir,
    serviceEntry,
    llamaServerBin,
    artifactSource: combinedArtifactSource([
      service.artifactSource,
      llama.artifactSource
    ]),
    artifactSources: {
      service: service.artifactSource,
      llamaServer: llama.artifactSource
    },
    host,
    port,
    healthUrl: `http://${host}:${port}/health`
  };
};

const missingRuntime = (
  runtime: LocalEmbeddingRuntimePaths,
  missing: string[]
): LocalEmbeddingRuntimeStatus => ({
  runtime: "native-embedding",
  state: "not_configured",
  message: `Bundled-local native Embedding Service runtime is missing: ${missing.join(", ")}.`,
  action:
    runtime.artifactSource === "source-checkout"
      ? "Build the Embedding Service and install llama-server assets with koed runtime install --provider homebrew --dependency-mode bundled-local --json on macOS, Linux, or WSL, or set KOED_EMBEDDING_LLAMA_SERVER_BIN."
      : "Inspect native runtime with koed runtime status --provider packaged --json, then install packaged assets with koed runtime install --provider packaged --dependency-mode bundled-local --json or Homebrew-backed assets with --provider homebrew on macOS, Linux, or WSL.",
  details: {
    missing,
    artifactSource: runtime.artifactSource,
    artifactSources: runtime.artifactSources
  },
  paths: runtime
});

const runtimeMissing = (
  runtime: LocalEmbeddingRuntimePaths,
  exists: typeof existsSync
): string[] =>
  (
    [
      ["Embedding Service entry", runtime.serviceEntry, false],
      ["llama-server", runtime.llamaServerBin, true]
    ] satisfies Array<[string, string, boolean]>
  ).flatMap(([name, file, mustExecute]) => {
    if (!exists(file)) return [`${name} (${file})`];
    if (mustExecute && !isRuntimeExecutable(file)) {
      return [`${name} is not executable (${file})`];
    }
    return [];
  });

export const localEmbeddingRuntimeAvailable = (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv = process.env,
  exists: typeof existsSync = existsSync
): boolean =>
  runtimeMissing(
    resolveLocalEmbeddingRuntimePaths(paths, environment, exists),
    exists
  ).length === 0;

export const resolveBundledEmbeddingMode = (
  paths: KoedServerPaths,
  environment?: NodeJS.ProcessEnv,
  exists?: typeof existsSync
): "native" => {
  void paths;
  void environment;
  void exists;
  return "native";
};

export const localEmbeddingEnv = (
  runtime: LocalEmbeddingRuntimePaths
): NodeJS.ProcessEnv => ({
  EMBEDDING_SERVICE_HOST: runtime.host,
  EMBEDDING_SERVICE_PORT: runtime.port,
  EMBEDDING_SERVICE_HOST_PORT: runtime.port,
  EMBEDDING_SERVICE_URL: `http://${runtime.host}:${runtime.port}`,
  LLAMA_SERVER_BINARY: runtime.llamaServerBin,
  EMBEDDING_LLAMA_SERVER_BINARY: runtime.llamaServerBin
});

export const collectLocalEmbeddingRuntimeStatus = async (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: LocalEmbeddingRuntimeDependencies = {}
): Promise<LocalEmbeddingRuntimeStatus> => {
  const exists = dependencies.existsSync ?? existsSync;
  const fetcher = dependencies.fetch ?? globalThis.fetch.bind(globalThis);
  const runtime = resolveLocalEmbeddingRuntimePaths(
    paths,
    environment,
    exists,
    dependencies.appRuntime
  );
  const missing = runtimeMissing(runtime, exists);
  if (missing.length > 0) {
    return missingRuntime(runtime, missing);
  }
  try {
    const response = await fetcher(runtime.healthUrl);
    const text = await response.text();
    const body = text ? (JSON.parse(text) as { status?: string }) : {};
    if (response.ok && body.status === "ok") {
      return {
        runtime: "native-embedding",
        state: "healthy",
        message: "Bundled-local native Embedding Service is running.",
        details: {
          healthUrl: runtime.healthUrl,
          artifactSource: runtime.artifactSource,
          artifactSources: runtime.artifactSources
        },
        paths: runtime
      };
    }
    return {
      runtime: "native-embedding",
      state: "starting",
      message: "Bundled-local native Embedding Service is not ready yet.",
      details: {
        healthUrl: runtime.healthUrl,
        httpStatus: response.status,
        artifactSource: runtime.artifactSource,
        artifactSources: runtime.artifactSources
      },
      paths: runtime
    };
  } catch (error) {
    return {
      runtime: "native-embedding",
      state: "starting",
      message: "Bundled-local native Embedding Service is not reachable yet.",
      details: {
        healthUrl: runtime.healthUrl,
        artifactSource: runtime.artifactSource,
        artifactSources: runtime.artifactSources,
        error: error instanceof Error ? error.message : String(error)
      },
      paths: runtime
    };
  }
};

/**
 * The native Embedding Service leads its own process group on POSIX, in
 * release and source runtimes alike. Its llama-server child joins that group,
 * so koed-server can stop both together, even when the service exits before
 * it stops llama-server (killed after the grace period, signalled during
 * model load, or after a supervisor crash). Windows has no process groups.
 */
export const embeddingServiceLeadsProcessGroup = (
  paths: Pick<KoedServerPaths, "nativeSelectionRoot">,
  platform: NodeJS.Platform = process.platform
): boolean => {
  void paths;
  return platform !== "win32";
};

export const startLocalEmbeddingRuntime = (
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: LocalEmbeddingRuntimeDependencies = {}
): LocalEmbeddingRuntimeStartResult => {
  const exists = dependencies.existsSync ?? existsSync;
  const spawn = dependencies.spawn ?? (nodeSpawn as SpawnLike);
  const runtime = resolveLocalEmbeddingRuntimePaths(
    paths,
    environment,
    exists,
    dependencies.appRuntime
  );
  const env = {
    ...environment,
    ...localEmbeddingEnv(runtime),
    LOG_LEVEL: trim(environment.EMBEDDING_LOG_LEVEL) ?? environment.LOG_LEVEL
  };
  const missing = runtimeMissing(runtime, exists);
  if (missing.length > 0) {
    return { ok: false, status: missingRuntime(runtime, missing), env };
  }
  const child = spawn(process.execPath, [runtime.serviceEntry], {
    cwd: runtime.appDir,
    // koed-server stops its owned llama-server descendants with the group.
    ...(embeddingServiceLeadsProcessGroup(paths) ? { detached: true } : {}),
    env,
    // Windows cannot deliver a catchable SIGTERM. Disconnecting the
    // supervisor's private IPC channel lets the service stop llama-server.
    stdio:
      process.platform === "win32"
        ? ["inherit", "inherit", "inherit", "ipc"]
        : "inherit",
    windowsHide: true
  });
  child.on("exit", (code) => {
    console.log(
      `Native Embedding Service exited with code ${code ?? "signal"}.`
    );
  });
  return {
    ok: true,
    env,
    process: child,
    status: {
      runtime: "native-embedding",
      state: "starting",
      message: "Bundled-local native Embedding Service is starting.",
      details: {
        pid: child.pid ?? null,
        healthUrl: runtime.healthUrl,
        artifactSource: runtime.artifactSource,
        artifactSources: runtime.artifactSources
      },
      paths: runtime
    }
  };
};

import { cpus } from "node:os";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  mlxCheckpoint,
  mlxCheckpointHash,
  mlxModelKey,
  verifyMlxCheckpoint,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import { loadExplicitServiceEnvFile } from "@koed-labs/shared/env-file";
import type { AccelerationPolicy } from "./acceleration.js";
import { resourceProfileValues } from "@koed-labs/shared/resource-profiles";

export interface SupportedEmbeddingModel {
  key: string;
  repo: string;
  file: string;
  dimensions: number;
}

export interface EmbeddingServiceEnv {
  runtime: { kind: "llama-server" } | { kind: "swift-mlx"; binary: string };
  host: string;
  port: number;
  modelKey: string;
  modelRepo: string;
  modelFile: string;
  modelPath: string | null;
  modelName: string;
  modelArtifact: string;
  modelArtifactRevision: string;
  modelArtifactSha256: string;
  modelTokenizer: string;
  modelTokenizerRevision: string;
  embeddingAccelerationPolicy: AccelerationPolicy;
  embeddingAccelerationDevice: string | null;
  embeddingGpuIdleUnloadSeconds: number;
  expectedDimensions: number;
  batchLimit: number;
  llamaNCtx: number;
  embeddingMaxTokens: number;
  embeddingMaxTextChars: number;
  embeddingMaxRequestChars: number;
  llamaNThreads: number;
  llamaNBatch: number;
  llamaBatchTokenHeadroom: number;
  llamaNUbatch: number;
  llamaParallel: number;
  llamaServerBinary: string;
  llamaServerStartupTimeoutSeconds: number;
  embeddingServerPort: number;

  embeddingServiceToken: string;
  runtimeVersion: string;
  logLevel: string;
}

export const SUPPORTED_EMBEDDING_MODELS: Record<
  string,
  SupportedEmbeddingModel
> = {
  [mlxModelKey]: {
    key: mlxModelKey,
    repo: mlxCheckpoint.repo,
    file: "model.safetensors",
    dimensions: 1024
  },
  "qwen3-0.6b": {
    key: "qwen3-0.6b",
    repo: "Qwen/Qwen3-Embedding-0.6B-GGUF",
    file: "Qwen3-Embedding-0.6B-Q8_0.gguf",
    dimensions: 1024
  }
};

export const DEFAULT_EMBEDDING_MODEL_KEY = "qwen3-0.6b";
export const DEFAULT_EMBEDDING_MAX_TOKENS = 4096;
export const DEFAULT_LLAMA_N_CTX = 8192;
export const DEFAULT_LLAMA_BATCH_TOKEN_HEADROOM = 8;
export const DEFAULT_LLAMA_SERVER_BINARY = "/opt/llama.cpp/llama-server";
export const QWEN_OPERATIONAL_MAX_TOKENS = 32768;

const appEnvPath = fileURLToPath(new URL("../.env", import.meta.url));

const parseEnvLine = (line: string): [string, string] | null => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }
  const separator = trimmed.indexOf("=");
  if (separator <= 0) {
    return null;
  }
  const key = trimmed.slice(0, separator).trim();
  let value = trimmed.slice(separator + 1).trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  return key ? [key, value] : null;
};

export const loadEmbeddingServiceEnv = (
  path: string | undefined = undefined,
  environment: NodeJS.ProcessEnv = process.env
): void => {
  if (path === undefined && loadExplicitServiceEnvFile(environment)) {
    return;
  }
  const selectedPath = path ?? appEnvPath;
  if (!existsSync(selectedPath)) {
    return;
  }
  for (const line of readFileSync(selectedPath, "utf8").split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (
      parsed &&
      parsed[0] !== "PRIVACY_RUNTIME_CONTROL_TOKEN" &&
      environment[parsed[0]] === undefined
    ) {
      environment[parsed[0]] = parsed[1];
    }
  }
};

export const intEnv = (
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number
): number => {
  const value = environment[name];
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const boolEnv = (
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: boolean
): boolean => {
  const value = environment[name];
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  return new Set(["1", "true", "yes", "on"]).has(value.trim().toLowerCase());
};

export const strEnv = (
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: string
): string => {
  const value = environment[name];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
};

const trim = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const accelerationPolicy = (
  value: string | undefined,
  name: string,
  defaultPolicy: AccelerationPolicy = "auto"
): AccelerationPolicy => {
  const normalized = value?.trim().toLowerCase() || defaultPolicy;
  if (!["auto", "cpu", "metal", "cuda"].includes(normalized)) {
    throw new Error(`${name} must be auto, cpu, metal, or cuda`);
  }
  return normalized as AccelerationPolicy;
};

const firstEnv = (
  environment: NodeJS.ProcessEnv,
  names: string[]
): string | undefined => {
  for (const name of names) {
    const value = trim(environment[name]);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
};

const optionalPathEnv = (
  environment: NodeJS.ProcessEnv,
  names: string[]
): string | null => firstEnv(environment, names) ?? null;

/** Default llama-server CPU threads: the Balanced resource profile value. */
export const defaultLlamaThreads = (cpuCount: number): number =>
  resourceProfileValues("balanced", cpuCount).embeddingThreads;

const intAlias = (
  environment: NodeJS.ProcessEnv,
  names: string[],
  fallback: number
): number => {
  for (const name of names) {
    const value = environment[name];
    if (value !== undefined && value.trim() !== "") {
      return intEnv(environment, name, fallback);
    }
  }
  return fallback;
};

const nonNegativeIntAlias = (
  environment: NodeJS.ProcessEnv,
  names: string[],
  fallback: number
): number => {
  for (const name of names) {
    const value = environment[name];
    if (value === undefined || value.trim() === "") continue;
    if (!/^\d+$/.test(value.trim())) {
      throw new Error(`${name} must be a non-negative integer`);
    }
    const parsed = Number(value.trim());
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`${name} must be a non-negative integer`);
    }
    return parsed;
  }
  return fallback;
};

export const verifyEmbeddingModelArtifact = async (
  config: Pick<
    EmbeddingServiceEnv,
    "modelPath" | "modelFile" | "modelArtifactSha256"
  > &
    Partial<Pick<EmbeddingServiceEnv, "runtime">>
): Promise<void> => {
  const modelPath = config.modelPath ?? `/models/${config.modelFile}`;
  if (config.runtime?.kind === "swift-mlx") {
    if (config.modelArtifactSha256 !== mlxCheckpointHash || !config.modelPath)
      throw new Error("Swift MLX requires the pinned checkpoint.");
    return verifyMlxCheckpoint(config.modelPath);
  }
  const actualArtifactSha256 = await sha256File(modelPath);
  if (actualArtifactSha256 !== config.modelArtifactSha256) {
    throw new Error(
      `embedding model artifact SHA-256 mismatch: configured ${config.modelArtifactSha256}, actual ${actualArtifactSha256}`
    );
  }
};

export const sha256File = async (path: string): Promise<string> => {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
};

export const resolveEnv = (
  environment: NodeJS.ProcessEnv = process.env
): EmbeddingServiceEnv => {
  const modelKey =
    firstEnv(environment, [
      "MODEL_KEY",
      "EMBEDDING_MODEL_KEY",
      "EMBEDDING_MODEL"
    ]) ?? DEFAULT_EMBEDDING_MODEL_KEY;
  const runtimeKind =
    trim(environment.KOED_INTERNAL_EMBEDDING_RUNTIME) ?? "llama-server";
  if (runtimeKind !== "swift-mlx" && runtimeKind !== "llama-server")
    throw new Error("Unknown embedding runtime.");
  if ((modelKey === mlxModelKey) !== (runtimeKind === "swift-mlx"))
    throw new Error("Embedding runtime and model format do not match.");
  const modelConfig = SUPPORTED_EMBEDDING_MODELS[modelKey];
  if (!modelConfig) {
    throw new Error(
      `Unsupported MODEL_KEY ${JSON.stringify(
        modelKey
      )}. Supported model keys: ${Object.keys(SUPPORTED_EMBEDDING_MODELS)
        .sort()
        .join(", ")}`
    );
  }
  const canonicalModel = resolveSupportedEmbeddingModelConfig(modelKey);
  const configuredArtifactSha256 =
    firstEnv(environment, [
      "MODEL_ARTIFACT_SHA256",
      "EMBEDDING_MODEL_ARTIFACT_SHA256",
      "KOED_EMBEDDING_MODEL_SHA256"
    ]) ?? canonicalModel.defaultArtifactSha256;
  if (!/^[a-f0-9]{64}$/i.test(configuredArtifactSha256)) {
    throw new Error(
      "embedding model artifact SHA-256 must be 64 hex characters"
    );
  }

  const llamaNCtx = Math.min(
    intAlias(
      environment,
      ["LLAMA_N_CTX", "EMBEDDING_LLAMA_N_CTX"],
      DEFAULT_LLAMA_N_CTX
    ),
    QWEN_OPERATIONAL_MAX_TOKENS
  );
  const llamaNBatch = intAlias(
    environment,
    ["LLAMA_N_BATCH", "EMBEDDING_LLAMA_N_BATCH"],
    8192
  );
  const llamaBatchTokenHeadroom = intAlias(
    environment,
    ["LLAMA_BATCH_TOKEN_HEADROOM", "EMBEDDING_LLAMA_BATCH_TOKEN_HEADROOM"],
    DEFAULT_LLAMA_BATCH_TOKEN_HEADROOM
  );
  const embeddingMaxTokens = Math.max(
    1,
    Math.min(
      intAlias(
        environment,
        ["EMBEDDING_MAX_TOKENS"],
        DEFAULT_EMBEDDING_MAX_TOKENS
      ),
      llamaNCtx,
      llamaNBatch - llamaBatchTokenHeadroom
    )
  );

  const embeddingServerPort = intAlias(
    environment,
    ["LLAMA_EMBEDDING_SERVER_PORT", "EMBEDDING_LLAMA_EMBEDDING_SERVER_PORT"],
    18080
  );

  const cpuCount = cpus().length || 1;
  const policy = accelerationPolicy(
    environment.KOED_EMBEDDING_ACCELERATION,
    "KOED_EMBEDDING_ACCELERATION"
  );
  const binary = trim(environment.KOED_INTERNAL_MLX_BINARY);
  const mlx = runtimeKind === "swift-mlx";
  if (
    mlx &&
    (!binary ||
      !trim(environment.MODEL_PATH) ||
      configuredArtifactSha256.toLowerCase() !== mlxCheckpointHash ||
      !["metal", "auto"].includes(policy) ||
      trim(environment.KOED_EMBEDDING_DEVICE))
  ) {
    throw new Error(
      "Swift MLX requires the installed checkpoint, executable and automatic Metal device selection."
    );
  }
  return {
    runtime:
      mlx && binary ? { kind: "swift-mlx", binary } : { kind: "llama-server" },
    host:
      firstEnv(environment, [
        "KOED_EMBEDDING_HOST",
        "EMBEDDING_SERVICE_HOST",
        "HOST"
      ]) ?? "127.0.0.1",
    port: intAlias(
      environment,
      [
        "KOED_EMBEDDING_PORT",
        "EMBEDDING_SERVICE_PORT",
        "EMBEDDING_SERVICE_HOST_PORT",
        "PORT"
      ],
      3800
    ),
    modelKey: modelConfig.key,
    modelRepo: modelConfig.repo,
    modelFile: modelConfig.file,
    modelPath: optionalPathEnv(environment, [
      "MODEL_PATH",
      "EMBEDDING_MODEL_PATH",
      "KOED_EMBEDDING_MODEL_PATH"
    ]),
    modelName: modelConfig.key,
    modelArtifact: mlx
      ? canonicalModel.artifact
      : (firstEnv(environment, [
          "MODEL_ARTIFACT",
          "EMBEDDING_MODEL_ARTIFACT",
          "KOED_EMBEDDING_MODEL_URL"
        ]) ?? canonicalModel.artifact),
    modelArtifactRevision: mlx
      ? canonicalModel.artifactRevision
      : (firstEnv(environment, [
          "MODEL_ARTIFACT_REVISION",
          "EMBEDDING_MODEL_ARTIFACT_REVISION"
        ]) ?? canonicalModel.artifactRevision),
    modelArtifactSha256: configuredArtifactSha256.toLowerCase(),
    modelTokenizer: canonicalModel.tokenizer,
    modelTokenizerRevision: canonicalModel.tokenizerRevision,
    embeddingAccelerationPolicy: policy,
    embeddingAccelerationDevice:
      trim(environment.KOED_EMBEDDING_DEVICE) ?? null,
    embeddingGpuIdleUnloadSeconds: nonNegativeIntAlias(
      environment,
      ["KOED_EMBEDDING_GPU_IDLE_UNLOAD_SECONDS"],
      300
    ),
    expectedDimensions: modelConfig.dimensions,
    batchLimit: intAlias(environment, ["EMBEDDING_BATCH_LIMIT"], 16),
    llamaNCtx,
    embeddingMaxTokens,
    embeddingMaxTextChars: intAlias(
      environment,
      ["EMBEDDING_MAX_TEXT_CHARS"],
      200000
    ),
    embeddingMaxRequestChars: intAlias(
      environment,
      ["EMBEDDING_MAX_REQUEST_CHARS"],
      1000000
    ),
    llamaNThreads: intAlias(
      environment,
      ["LLAMA_N_THREADS", "EMBEDDING_LLAMA_N_THREADS"],
      defaultLlamaThreads(cpuCount)
    ),
    llamaNBatch,
    llamaBatchTokenHeadroom,
    llamaNUbatch: intAlias(
      environment,
      ["LLAMA_N_UBATCH", "EMBEDDING_LLAMA_N_UBATCH"],
      512
    ),
    llamaParallel: intAlias(
      environment,
      ["LLAMA_PARALLEL", "EMBEDDING_LLAMA_PARALLEL"],
      1
    ),
    llamaServerBinary:
      firstEnv(environment, [
        "LLAMA_SERVER_BINARY",
        "EMBEDDING_LLAMA_SERVER_BINARY",
        "KOED_EMBEDDING_LLAMA_SERVER_BIN"
      ]) ?? DEFAULT_LLAMA_SERVER_BINARY,
    llamaServerStartupTimeoutSeconds: intAlias(
      environment,
      [
        "LLAMA_SERVER_STARTUP_TIMEOUT_SECONDS",
        "EMBEDDING_LLAMA_SERVER_STARTUP_TIMEOUT_SECONDS"
      ],
      180
    ),
    embeddingServerPort,

    embeddingServiceToken: environment.EMBEDDING_SERVICE_TOKEN?.trim() ?? "",
    runtimeVersion:
      trim(environment.KOED_EMBEDDING_RUNTIME_VERSION) ?? "unknown",
    logLevel:
      firstEnv(environment, ["LOG_LEVEL", "EMBEDDING_LOG_LEVEL"]) ?? "info"
  };
};

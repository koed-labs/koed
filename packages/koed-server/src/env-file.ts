import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnvFile } from "@koed-labs/shared/env-file";

export {
  parseEnvFile,
  type ParseEnvFileOptions
} from "@koed-labs/shared/env-file";

/**
 * Resolves a relative `KOED_ENV_PATH` against the launching process's working
 * directory. Detached supervisors start in another directory, so the path must
 * be absolute before it crosses that spawn.
 */
export const withAbsoluteEnvPath = (
  environment: NodeJS.ProcessEnv,
  cwd: string = process.cwd()
): NodeJS.ProcessEnv => {
  const selectedPath = environment.KOED_ENV_PATH?.trim();
  return selectedPath
    ? { ...environment, KOED_ENV_PATH: resolve(cwd, selectedPath) }
    : environment;
};

// The generated app examples supply GGUF defaults for standalone services.
// On Apple silicon they are not an Operator choice of the bundled engine.
// Remove only the intact pair inside the generated block, before parsing,
// so assignments elsewhere (even to the same values) still take precedence.
const withoutGeneratedGgufDefaults = (contents: string): string => {
  const lines = contents.split(/\r?\n/);
  const start = lines.indexOf("# BEGIN GENERATED APP ENV EXAMPLES");
  const end = lines.indexOf("# END GENERATED APP ENV EXAMPLES", start + 1);
  if (start < 0 || end < 0) return contents;
  const model = lines.indexOf("EMBEDDING_MODEL_KEY=qwen3-0.6b", start + 1);
  const binary = lines.indexOf(
    "EMBEDDING_LLAMA_SERVER_BINARY=/opt/llama.cpp/llama-server",
    start + 1
  );
  if (model < 0 || model >= end || binary < 0 || binary >= end) return contents;
  lines[model] = "";
  lines[binary] = "";
  return lines.join("\n");
};

export const loadRepoEnv = (
  repoRoot: string,
  environment: NodeJS.ProcessEnv = process.env
): Record<string, string> => {
  const explicitPath = environment.KOED_ENV_PATH?.trim();
  const envPath = explicitPath
    ? resolve(explicitPath)
    : resolve(repoRoot, ".env");
  if (!existsSync(envPath)) {
    return {};
  }
  // An explicitly selected profile uses the strict grammar everywhere, so
  // rereads match what the supervisor and services parsed at startup.
  const contents = readFileSync(envPath, "utf8");
  if (explicitPath)
    return parseEnvFile(contents, { strict: true, source: envPath });
  if (process.platform !== "darwin" || process.arch !== "arm64")
    return parseEnvFile(contents);
  const values = parseEnvFile(withoutGeneratedGgufDefaults(contents));
  return (environment.KOED_DEPENDENCY_MODE ?? values.KOED_DEPENDENCY_MODE) ===
    "external"
    ? parseEnvFile(contents)
    : values;
};

export const environmentWithRepoEnv = (
  repoRoot: string,
  environment: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv => ({
  ...loadRepoEnv(repoRoot, environment),
  ...environment
});

export const resolveApiUrl = (
  environment: NodeJS.ProcessEnv,
  repoEnv: Record<string, string>
): string =>
  (
    (environment.KOED_AUTO_PORTS === "1" && environment.API_HOST_PORT
      ? `http://localhost:${environment.API_HOST_PORT}`
      : null) ??
    environment.MEMORY_API_URL ??
    (environment.API_HOST_PORT
      ? `http://localhost:${environment.API_HOST_PORT}`
      : null) ??
    repoEnv.MEMORY_API_URL ??
    (repoEnv.API_HOST_PORT
      ? `http://localhost:${repoEnv.API_HOST_PORT}`
      : null) ??
    environment.CODEX_MEMORY_BASE_URL ??
    repoEnv.CODEX_MEMORY_BASE_URL ??
    "http://localhost:3300"
  ).trim();

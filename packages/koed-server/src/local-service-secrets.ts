import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { withWindowsLocalServiceSecrets } from "@koed-labs/shared/windows-runtime";
import type { KoedServerPaths } from "./paths.js";

const secretNames = [
  "POSTGRES_PASSWORD",
  "API_DATA_ENCRYPTION_KEY",
  "OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY",
  "TEAM_MEMORY_DATA_ENCRYPTION_KEY",
  "API_TOKEN_PEPPER",
  "COLLABORATION_LOCAL_BROKER_SECRET",
  "COLLABORATION_REALTIME_CURSOR_SECRET",
  "EMBEDDING_SERVICE_TOKEN",
  "PRIVACY_SERVICE_TOKEN",
  "PRIVACY_RUNTIME_CONTROL_TOKEN",
  "KOED_OPS_METRICS_TOKEN"
] as const;

type LocalServiceSecretName = (typeof secretNames)[number];
export type LocalServiceSecrets = Partial<
  Record<LocalServiceSecretName, string>
>;

export type LocalServiceSecretsReadResult =
  | { state: "absent"; path: string }
  | { state: "invalid"; path: string; error: string }
  | {
      state: "valid";
      path: string;
      secrets: LocalServiceSecrets;
      stored: Record<string, unknown>;
    };

interface LocalServiceSecretsDependencies {
  existsSync?: typeof existsSync;
  readFileSync?: typeof readFileSync;
  writeFileSync?: typeof writeFileSync;
  randomBytes?: typeof randomBytes;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseLocalServiceSecrets = (
  value: unknown
): LocalServiceSecrets | string => {
  if (!isRecord(value)) return "expected a JSON object";
  const secrets: LocalServiceSecrets = {};
  for (const name of secretNames) {
    const secret = value[name];
    if (secret === undefined) continue;
    if (typeof secret !== "string" || !secret.trim()) {
      return `${name} must be a non-empty string`;
    }
    secrets[name] = secret;
  }
  return secrets;
};

export const localServiceSecretsPath = (paths: KoedServerPaths): string =>
  resolve(paths.configDir, "local-service-secrets.json");

const decodeLocalServiceSecrets = (
  path: string,
  text: string | null
): LocalServiceSecretsReadResult => {
  if (text === null) return { state: "absent", path };
  try {
    const stored: unknown = JSON.parse(text);
    const parsed = parseLocalServiceSecrets(stored);
    return typeof parsed === "string"
      ? { state: "invalid", path, error: parsed }
      : {
          state: "valid",
          path,
          secrets: parsed,
          stored: stored as Record<string, unknown>
        };
  } catch {
    return { state: "invalid", path, error: "expected valid JSON" };
  }
};

export const readLocalServiceSecrets = (
  paths: KoedServerPaths,
  dependencies: LocalServiceSecretsDependencies = {}
): LocalServiceSecretsReadResult => {
  const path = localServiceSecretsPath(paths);
  try {
    if (process.platform === "win32") {
      return withWindowsLocalServiceSecrets(paths.koedHome, path, (text) => ({
        result: decodeLocalServiceSecrets(path, text)
      }));
    }
    if (!(dependencies.existsSync ?? existsSync)(path))
      return { state: "absent", path };
    return decodeLocalServiceSecrets(
      path,
      String((dependencies.readFileSync ?? readFileSync)(path, "utf8"))
    );
  } catch {
    return {
      state: "invalid",
      path,
      error: "cannot read private service configuration"
    };
  }
};

const generatedSecrets = (
  existing: LocalServiceSecrets,
  random: typeof randomBytes,
  generatePostgresPassword: boolean,
  existingPostgresCluster: boolean
): LocalServiceSecrets => ({
  ...existing,
  ...(existing.POSTGRES_PASSWORD
    ? { POSTGRES_PASSWORD: existing.POSTGRES_PASSWORD }
    : generatePostgresPassword
      ? { POSTGRES_PASSWORD: random(32).toString("base64url") }
      : {}),
  API_DATA_ENCRYPTION_KEY:
    existing.API_DATA_ENCRYPTION_KEY ??
    (existingPostgresCluster ? undefined : random(32).toString("base64")),
  OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY:
    existing.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY ??
    (existingPostgresCluster ? undefined : random(32).toString("base64")),
  TEAM_MEMORY_DATA_ENCRYPTION_KEY:
    existing.TEAM_MEMORY_DATA_ENCRYPTION_KEY ??
    (existingPostgresCluster ? undefined : random(32).toString("base64")),
  API_TOKEN_PEPPER:
    existing.API_TOKEN_PEPPER ??
    (existingPostgresCluster ? undefined : random(48).toString("base64url")),
  COLLABORATION_LOCAL_BROKER_SECRET:
    existing.COLLABORATION_LOCAL_BROKER_SECRET ??
    random(48).toString("base64url"),
  COLLABORATION_REALTIME_CURSOR_SECRET:
    existing.COLLABORATION_REALTIME_CURSOR_SECRET ??
    random(48).toString("base64url"),
  EMBEDDING_SERVICE_TOKEN:
    existing.EMBEDDING_SERVICE_TOKEN ?? random(32).toString("base64url"),
  PRIVACY_SERVICE_TOKEN:
    existing.PRIVACY_SERVICE_TOKEN ?? random(32).toString("base64url"),
  PRIVACY_RUNTIME_CONTROL_TOKEN:
    existing.PRIVACY_RUNTIME_CONTROL_TOKEN ?? random(32).toString("base64url"),
  KOED_OPS_METRICS_TOKEN:
    existing.KOED_OPS_METRICS_TOKEN ?? random(32).toString("base64url")
});

const prepareLocalServiceSecrets = (
  readResult: LocalServiceSecretsReadResult,
  environment: NodeJS.ProcessEnv,
  dependencies: LocalServiceSecretsDependencies,
  options: { existingPostgresCluster?: boolean; teamEnabled?: boolean }
): { result: NodeJS.ProcessEnv; write?: string } => {
  if (readResult.state === "invalid") {
    throw new Error(
      `Cannot use local service secrets at ${readResult.path}: ${readResult.error}. Preserve the file and restore valid secrets before starting.`
    );
  }
  const existing =
    readResult.state === "valid" ? readResult.secrets : ({} as const);
  const explicitPassword =
    environment.POSTGRES_PASSWORD?.trim() ||
    environment.KOED_BUNDLED_POSTGRES_PASSWORD?.trim();
  if (
    options.existingPostgresCluster &&
    !explicitPassword &&
    !existing.POSTGRES_PASSWORD
  ) {
    throw new Error(
      `The existing bundled-local Postgres cluster has no available credential. Preserve ${readResult.path} and the data directory; restore the original credential or explicitly configure POSTGRES_PASSWORD before starting.`
    );
  }
  if (options.existingPostgresCluster) {
    const usesExternalKey = (value: string | undefined): boolean =>
      ["managed_kms", "byok", "cmek"].includes(value?.trim() ?? "");
    const required: Array<[LocalServiceSecretName, string | undefined]> = [
      [
        "API_DATA_ENCRYPTION_KEY",
        environment.API_DATA_ENCRYPTION_KEY?.trim() ||
          environment.DATA_ENCRYPTION_KEY?.trim() ||
          (usesExternalKey(environment.API_ENVELOPE_ENCRYPTION_PROVIDER)
            ? "external"
            : undefined)
      ],
      ["API_TOKEN_PEPPER", environment.API_TOKEN_PEPPER?.trim()],
      ...(options.teamEnabled
        ? [
            [
              "OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY",
              environment.OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY?.trim() ||
                (usesExternalKey(
                  environment.OWNER_PRIVATE_REPLICA_ENVELOPE_ENCRYPTION_PROVIDER
                )
                  ? "external"
                  : undefined)
            ] as [LocalServiceSecretName, string | undefined],
            [
              "TEAM_MEMORY_DATA_ENCRYPTION_KEY",
              environment.API_TEAM_MEMORY_DATA_ENCRYPTION_KEY?.trim() ||
                environment.TEAM_MEMORY_DATA_ENCRYPTION_KEY?.trim() ||
                (usesExternalKey(
                  environment.API_TEAM_MEMORY_ENVELOPE_ENCRYPTION_PROVIDER ??
                    environment.TEAM_MEMORY_ENVELOPE_ENCRYPTION_PROVIDER
                )
                  ? "external"
                  : undefined)
            ] as [LocalServiceSecretName, string | undefined]
          ]
        : [])
    ];
    const missing = required
      .filter(([name, supplied]) => !supplied && !existing[name])
      .map(([name]) => name);
    if (missing.length) {
      throw new Error(
        `Existing bundled-local service secrets are unavailable (${missing.join(", ")}). Preserve ${readResult.path} and the data directory; restore the original secrets or explicitly configure their existing values before starting.`
      );
    }
  }
  const secrets = generatedSecrets(
    existing,
    dependencies.randomBytes ?? randomBytes,
    !explicitPassword,
    Boolean(options.existingPostgresCluster)
  );
  const changed = secretNames.some((name) => existing[name] !== secrets[name]);
  return {
    result: {
      ...secrets,
      ...environment,
      ...(explicitPassword ? { POSTGRES_PASSWORD: explicitPassword } : {})
    },
    ...(changed
      ? {
          write: `${JSON.stringify({ ...(readResult.state === "valid" ? readResult.stored : {}), ...secrets }, null, 2)}\n`
        }
      : {})
  };
};

export const ensurePackagedLocalServiceSecrets = (
  paths: KoedServerPaths,
  packaged: boolean,
  environment: NodeJS.ProcessEnv,
  dependencies: LocalServiceSecretsDependencies = {},
  options: { existingPostgresCluster?: boolean; teamEnabled?: boolean } = {}
): NodeJS.ProcessEnv => {
  if (!packaged) return environment;
  const path = localServiceSecretsPath(paths);
  const prepare = (current: LocalServiceSecretsReadResult) =>
    prepareLocalServiceSecrets(current, environment, dependencies, options);
  if (process.platform === "win32") {
    return withWindowsLocalServiceSecrets(paths.koedHome, path, (text) =>
      prepare(decodeLocalServiceSecrets(path, text))
    );
  }
  const { result, write } = prepare(
    readLocalServiceSecrets(paths, dependencies)
  );
  if (write !== undefined)
    (dependencies.writeFileSync ?? writeFileSync)(path, write, { mode: 0o600 });
  return result;
};

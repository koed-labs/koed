import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import {
  readRecommendationStorageSnapshot,
  recommendationTokenHash,
  RecommendationSnapshotError,
  type RecommendationSnapshotLimits
} from "@koed-labs/db";
import {
  createEnvelopeEncryptionProviderFromEnvironment,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import {
  defaultComparisonSettings,
  latency,
  phase0bComparison,
  scoreFrozenComparison
} from "./comparison.js";
import {
  fixtureStorageContract,
  recommendationStorageFixture
} from "./snapshot-fixture.js";
import { adaptStorageSnapshot } from "./snapshot.js";
import { recommendationChallenge } from "./snapshot-challenge.js";

const usage = `Usage: eval:recommendations:snapshot <synthetic|personal-memory|score>

  synthetic [--review-out NEW_PATH]
  personal-memory --authorize-personal-snapshot --user-id USER_UUID --project-id PROJECT_UUID
                  [--project-id PROJECT_UUID ...] [--window-days 90] [--until UTC_TIMESTAMP]
                  [--partition held-out|development] [--split-seed LABEL]
                  [--prompt-cosine 0.90] [--leaf-cosine 0.90]
                  [--max-sessions 500] [--review-out NEW_PRIVATE_PATH]
  score --report FROZEN_JSON --labels REVIEW_JSON

Personal Memory requires explicit KOED_RECOMMENDATIONS_DATABASE_URL (local TCP),
KOED_RECOMMENDATIONS_API_TOKEN, and KOED_RECOMMENDATIONS_API_TOKEN_PEPPER.
Optional local decryption uses KOED_RECOMMENDATIONS_DATA_ENCRYPTION_KEY.
`;

class UsageError extends Error {}
function positiveInteger(
  input: string | undefined,
  fallback: number,
  max: number
) {
  if (input === undefined) return fallback;
  const value = /^\d+$/.test(input) ? Number(input) : NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw new UsageError("A numeric option is outside its supported bounds");
  return value;
}

function threshold(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const parsed = /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
  if (!(parsed > 0 && parsed <= 1))
    throw new UsageError(
      "Cosine thresholds must be above zero and at most one"
    );
  return parsed;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function dateWindow(days: number, untilOption?: string) {
  if (
    untilOption &&
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(untilOption)
  )
    throw new UsageError("The window end must be a UTC ISO timestamp");
  const now = Date.now();
  const end = untilOption ? Date.parse(untilOption) : now;
  if (
    !(end <= now) ||
    (untilOption &&
      new Date(end).toISOString().replace(".000Z", "Z") !==
        untilOption.replace(".000Z", "Z"))
  )
    throw new UsageError(
      "The window end must be a real UTC timestamp at or before now"
    );
  return {
    from: new Date(end - days * 86_400_000).toISOString(),
    until: new Date(end).toISOString()
  };
}

function localDatabase(env: NodeJS.ProcessEnv): pg.PoolConfig {
  const connection = env.KOED_RECOMMENDATIONS_DATABASE_URL;
  if (!connection)
    throw new UsageError("An explicit local PostgreSQL connection is required");
  let url: URL;
  try {
    url = new URL(connection);
  } catch {
    throw new UsageError("The explicit PostgreSQL connection is invalid");
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    !url.username ||
    !url.password ||
    !url.port ||
    url.pathname.length < 2 ||
    url.search ||
    url.hash
  )
    throw new UsageError(
      "Use a local PostgreSQL TCP URL with explicit port, database and credentials"
    );
  try {
    return {
      host: url.hostname === "[::1]" ? "::1" : "127.0.0.1",
      port: positiveInteger(url.port, 5432, 65_535),
      database: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      ssl: false,
      max: 1,
      connectionTimeoutMillis: 5_000,
      application_name: "koed-recommendations-eval"
    };
  } catch {
    throw new UsageError("The explicit PostgreSQL connection is invalid");
  }
}

async function writeReview(path: string, data: unknown) {
  const file = await open(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600
  );
  try {
    await file.writeFile(JSON.stringify(data, null, 2) + "\n");
  } finally {
    await file.close();
  }
}

async function readJson(path: string) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const status = await file.stat();
    if (!status.isFile() || status.size > 4 * 1024 * 1024)
      throw new UsageError(
        "The scoring input must be a regular JSON file under 4 MiB"
      );
    return JSON.parse(await file.readFile({ encoding: "utf8" })) as unknown;
  } finally {
    await file.close();
  }
}

const reviewOption = { "review-out": { type: "string" } } as const;

export async function runRecommendationSnapshotCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  write: (output: string) => void
) {
  const [mode, ...options] = args;
  if (
    !mode ||
    mode === "--help" ||
    (options.length === 1 && options[0] === "--help")
  ) {
    write(usage);
    return;
  }
  if (mode === "score") {
    const { values } = parseArgs({
      args: options,
      options: { report: { type: "string" }, labels: { type: "string" } }
    });
    if (!values.report || !values.labels)
      throw new UsageError(
        "Scoring requires the frozen report and matching review labels"
      );
    const [report, labels] = await Promise.all([
      readJson(values.report),
      readJson(values.labels)
    ]);
    write(
      JSON.stringify(scoreFrozenComparison(report, labels), null, 2) + "\n"
    );
    return;
  }
  if (mode === "synthetic") {
    const { values } = parseArgs({ args: options, options: reviewOption });
    const { snapshot, scope } = recommendationStorageFixture();
    const { sample, exclusions } = adaptStorageSnapshot(
      snapshot,
      scope,
      fixtureStorageContract
    );
    const { report, packet } = phase0bComparison(
      sample,
      {
        ...defaultComparisonSettings,
        splitSeed: "fixture-holdout-117"
      },
      "synthetic",
      Boolean(values["review-out"])
    );
    if (values["review-out"]) await writeReview(values["review-out"], packet);
    write(
      JSON.stringify(
        {
          ...report,
          storageSnapshot: { exclusions },
          challenge: recommendationChallenge()
        },
        null,
        2
      ) + "\n"
    );
    return;
  }
  if (mode !== "personal-memory")
    throw new UsageError("Choose synthetic, personal-memory, or score");

  const { values } = parseArgs({
    args: options,
    options: {
      ...reviewOption,
      "authorize-personal-snapshot": { type: "boolean" },
      "user-id": { type: "string" },
      "project-id": { type: "string", multiple: true },
      "window-days": { type: "string" },
      until: { type: "string" },
      partition: { type: "string" },
      "split-seed": { type: "string" },
      "prompt-cosine": { type: "string" },
      "leaf-cosine": { type: "string" },
      "max-sessions": { type: "string" }
    }
  });
  if (!values["authorize-personal-snapshot"])
    throw new UsageError(
      "Explicit authorization for the Personal Memory snapshot is required"
    );
  const ownerUserId = values["user-id"]?.toLowerCase();
  const projectIds = [
    ...new Set((values["project-id"] ?? []).map((id) => id.toLowerCase()))
  ];
  if (
    !ownerUserId ||
    !uuid.test(ownerUserId) ||
    !projectIds.length ||
    projectIds.length > 20 ||
    !projectIds.every((id) => uuid.test(id))
  )
    throw new UsageError(
      "Choose one User UUID and between one and twenty named Project UUIDs"
    );
  const scope = {
    ownerUserId,
    projectIds,
    ...dateWindow(positiveInteger(values["window-days"], 90, 365), values.until)
  };
  const partition = values.partition ?? defaultComparisonSettings.partition;
  if (partition !== "held-out" && partition !== "development")
    throw new UsageError("Review partition must be development or held-out");
  const splitSeed = values["split-seed"] ?? defaultComparisonSettings.splitSeed;
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(splitSeed))
    throw new UsageError("Use a short alphanumeric split label");
  const comparison = {
    ...defaultComparisonSettings,
    partition,
    splitSeed,
    promptCosine: threshold(
      values["prompt-cosine"],
      defaultComparisonSettings.promptCosine
    ),
    leafCosine: threshold(
      values["leaf-cosine"],
      defaultComparisonSettings.leafCosine
    )
  } as const;
  const token = env.KOED_RECOMMENDATIONS_API_TOKEN;
  const pepper = env.KOED_RECOMMENDATIONS_API_TOKEN_PEPPER;
  if (!token || !/^cmt_[A-Za-z0-9_-]{43}$/.test(token) || pepper === undefined)
    throw new UsageError(
      "The owning User's Personal API Token and the deployment pepper are required"
    );

  const embeddingModel = resolveSupportedEmbeddingModelConfig();
  const artifactHash =
    env.KOED_RECOMMENDATIONS_EMBEDDING_MODEL_SHA256 ??
    embeddingModel.defaultArtifactSha256;
  if (!/^[a-f0-9]{64}$/.test(artifactHash))
    throw new UsageError("Use the model artifact's lowercase SHA-256 digest");
  const contract = {
    model: embeddingModel.key,
    dimensions: embeddingModel.dimensions,
    version: embeddingModel.key,
    artifactHash,
    tokenizer: embeddingModel.tokenizer,
    inputTransform: embeddingModel.inputTransform,
    pooling: embeddingModel.pooling,
    normalization: embeddingModel.normalization
  };
  const limits: RecommendationSnapshotLimits = {
    sessions: positiveInteger(values["max-sessions"], 500, 1_000),
    events: 12_000,
    nodes: 2_000,
    links: 28_000,
    vectors: 9_000,
    statementTimeoutMs: 10_000,
    readTimeoutMs: 90_000
  };
  const provider = createEnvelopeEncryptionProviderFromEnvironment({
    environment: {
      API_DATA_ENCRYPTION_KEY: env.KOED_RECOMMENDATIONS_DATA_ENCRYPTION_KEY
    }
  });
  const pool = new pg.Pool(localDatabase(env));
  // PostgreSQL driver errors can contain connection and query context.
  pool.on("error", () => undefined);
  const statementMs: number[] = [];
  const beforeRead = performance.now();
  const cpu = process.cpuUsage();
  let rawSnapshot;
  try {
    rawSnapshot = await readRecommendationStorageSnapshot(
      pool,
      {
        ...scope,
        limits,
        contract,
        tokenHash: recommendationTokenHash(pepper, token)
      },
      provider,
      (duration) => statementMs.push(duration)
    );
  } finally {
    await pool.end();
  }
  const used = process.cpuUsage(cpu);
  const read = {
    elapsedMs: performance.now() - beforeRead,
    clientCpuMs: (used.user + used.system) / 1_000,
    measuredSelectionStatementLatency: latency(statementMs)
  };
  const { sample, exclusions } = adaptStorageSnapshot(
    rawSnapshot,
    scope,
    contract
  );
  const { report, packet } = phase0bComparison(
    sample,
    comparison,
    "authorized_personal_memory",
    Boolean(values["review-out"])
  );
  if (values["review-out"]) await writeReview(values["review-out"], packet);
  const { artifactHash: _artifactHash, ...publicContract } = contract;
  write(
    JSON.stringify(
      {
        ...report,
        storageSnapshot: {
          limits,
          read,
          exclusions,
          selectedProjects: projectIds.length,
          embeddingContract: {
            ...publicContract,
            artifact:
              artifactHash === embeddingModel.defaultArtifactSha256
                ? "catalog_default"
                : "explicit_override"
          }
        }
      },
      null,
      2
    ) + "\n"
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runRecommendationSnapshotCli(process.argv.slice(2), process.env, (output) =>
    process.stdout.write(output)
  ).catch((error: unknown) => {
    const safeMessage =
      error instanceof UsageError ||
      error instanceof RecommendationSnapshotError
        ? error.message
        : "Recommendation evaluation failed. Check the command, approved scope, local configuration, and resource limits.";
    process.stderr.write(safeMessage + "\n");
    process.exitCode = 1;
  });
}

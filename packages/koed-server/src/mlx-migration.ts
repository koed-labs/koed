import type { MlxTransition } from "./acceleration-contract.js";
import { execFile } from "node:child_process";
import { cpus, release } from "node:os";
import { resolve } from "node:path";
import { statfsSync } from "node:fs";
import {
  type LocalRetrieval,
  localGgufEpoch,
  localMlxRule,
  readLegacyGgufEvidence,
  mlxCheckpointHash,
  embeddingArtifactEnvKeys,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import type { KoedServerPaths } from "./paths.js";
import { resolveKoedServerConfig } from "./config.js";
import { nativeDigest, nativeFileDigest } from "./native-payload-admission.js";
import {
  nativePathExists,
  payloadRoot,
  readNativeSelection
} from "./native-selection.js";
import {
  getNativeRuntimeCatalog,
  type NativeRuntimeCatalog
} from "./native-runtime-catalog.js";
import {
  mlxModelBytes,
  mlxBundleStatus,
  mlxManifest
} from "./mlx-model-bundle.js";
import { nativeLlamaServerOverride } from "./local-embedding-runtime.js";
import { ggufModelBytes } from "./mac-cpu-transition.js";
import {
  assertDirectoryChain,
  withStoppedRuntime
} from "./generation-lifecycle.js";
import { canonicalArtifactJson } from "./artifact-canonical-json.mjs";
import { assertMlxPolicy } from "./embedding-selection.js";
import { embeddingPolicy } from "./runtime-release-assets.js";

const gguf = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
type Selection = NonNullable<ReturnType<typeof readNativeSelection>>;
export function standardMigrationDatabase(env: NodeJS.ProcessEnv) {
  return ![
    "KOED_POSTGRES_BIN_DIR",
    "KOED_POSTGRES_DATA_DIR",
    "KOED_POSTGRES_HOST",
    "KOED_POSTGRES_PG_CTL_BIN",
    "KOED_POSTGRES_PSQL_BIN",
    "KOED_POSTGRES_INITDB_BIN"
  ].some((key) => env[key]?.trim());
}

export function canonicalProcessing(env: NodeJS.ProcessEnv) {
  // Generated local .env files spell out the same defaults as the services.
  // A different value changes (or cannot prove) the tested processing epoch.
  const defaults = {
    EMBEDDING_MODEL_KEY: gguf.key,
    EMBEDDING_QUERY_INSTRUCTION_ENABLED: "true",
    EMBEDDING_MAX_TOKENS: "4096",
    EMBEDDING_MAX_TEXT_CHARS: "200000",
    EMBEDDING_MAX_REQUEST_CHARS: "1000000",
    MEMORY_EVENT_MAX_TOKENS: "2048",
    LLAMA_N_CTX: "8192",
    LLAMA_N_BATCH: "8192",
    LLAMA_N_UBATCH: "512",
    LLAMA_BATCH_TOKEN_HEADROOM: "8",
    EMBEDDING_LLAMA_N_CTX: "8192",
    EMBEDDING_LLAMA_N_BATCH: "8192",
    EMBEDDING_LLAMA_N_UBATCH: "512",
    EMBEDDING_LLAMA_BATCH_TOKEN_HEADROOM: "8"
  };
  return (
    Object.entries(defaults).every(
      ([key, value]) => !env[key]?.trim() || env[key]?.trim() === value
    ) &&
    ![
      "EMBEDDING_QUERY_INSTRUCTION",
      "KOED_EMBEDDING_MODEL_PATH",
      "KOED_EMBEDDING_MODEL_URL",
      ...embeddingArtifactEnvKeys
    ].some((key) => env[key]?.trim()) &&
    !nativeLlamaServerOverride(env)
  );
}

function approved(catalog: NativeRuntimeCatalog) {
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    !("mlx" in catalog) ||
    !catalog.mlx
  )
    return;
  const darwin = release(),
    cpu = cpus()[0]?.model;
  return catalog.mlx.qualifiedHosts.some(
    (host) =>
      host.cpu === cpu &&
      host.darwin === darwin &&
      host.migration?.rule === localMlxRule &&
      host.migration.sourceRecipeId === catalog.core.recipeId
  )
    ? catalog.mlx.core
    : undefined;
}

const unavailable =
  "Koed couldn’t verify all stored memories for this switch. Keep your current setup.";
export class MigrationBlocked extends Error {}

// This runs under stopped-runtime ownership. PostgreSQL single-user mode
// takes its own data-directory lock, opens no listener and exits before the
// installer can proceed. No source text or vectors cross the process boundary.
async function queryStoppedIndex(
  paths: KoedServerPaths,
  root: string,
  database: string,
  sql: string
) {
  assertDirectoryChain(paths.koedHome, paths.postgresDataDir);
  if (
    !/^[a-zA-Z0-9_]{1,63}$/.test(database) ||
    !nativePathExists(resolve(paths.postgresDataDir, "PG_VERSION")) ||
    nativePathExists(resolve(paths.postgresDataDir, "postmaster.pid"))
  )
    throw new MigrationBlocked(unavailable);
  return new Promise<string>((accept, reject) => {
    const child = execFile(
      resolve(root, "postgres/bin/postgres"),
      [
        "--single",
        "-D",
        paths.postgresDataDir,
        "-c",
        "default_transaction_read_only=on",
        "-c",
        "search_path=pg_catalog,public",
        "-c",
        "statement_timeout=100000",
        database
      ],
      {
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        encoding: "utf8",
        timeout: 110000,
        maxBuffer: 65536
      },
      (error, stdout, stderr) => {
        if (error || /ERROR:|FATAL:|PANIC:/.test(stderr))
          reject(new MigrationBlocked(unavailable));
        else accept(stdout);
      }
    );
    child.stdin?.on("error", () => reject(new MigrationBlocked(unavailable)));
    child.stdin?.end(sql.replace(/\s+/g, " ") + "\n");
  });
}

export async function auditInstalledGguf(
  paths: KoedServerPaths,
  env: NodeJS.ProcessEnv,
  owner: Parameters<typeof withStoppedRuntime>[1]
) {
  const config = resolveKoedServerConfig(paths, env, { strict: true });
  if (
    config.dependencyMode !== "bundled-local" ||
    !standardMigrationDatabase(env)
  )
    throw new MigrationBlocked(
      "Index inspection requires the standard bundled database."
    );
  return withStoppedRuntime(paths, owner, async () => {
    const selected = readNativeSelection(paths, getNativeRuntimeCatalog());
    if (!selected || !("llamaCpp" in selected.pin.components))
      throw new MigrationBlocked(
        "Index inspection requires a verified GGUF installation."
      );
    return inspectGgufIndex(
      paths,
      selected.root,
      env.POSTGRES_DB?.trim() || "koed"
    );
  });
}

export async function inspectGgufIndex(
  paths: KoedServerPaths,
  root: string,
  database: string
) {
  const {
    ggufAuditSql,
    ggufHistoryAuditSql,
    parseGgufAudit,
    describeGgufAudit
  } = await import("./gguf-index-audit.js");
  const history = readLegacyGgufEvidence(paths.koedHome);
  const result = await queryStoppedIndex(
    paths,
    root,
    database,
    history ? ggufHistoryAuditSql(history) : ggufAuditSql
  );
  const match = result.match(
    /audit = "koed-audit:([0-9a-f]{64}(?::[0-9]+){7})"/
  );
  if (!match) throw new MigrationBlocked(unavailable);
  return describeGgufAudit(parseGgufAudit(match[1]!), history);
}

export async function inspectMixedIndex(
  paths: KoedServerPaths,
  root: string,
  database: string
) {
  const { mixedIndexAuditSql, parseGgufAudit, canReuseLegacyGguf } =
    await import("./gguf-index-audit.js");
  const history = readLegacyGgufEvidence(paths.koedHome);
  const result = await queryStoppedIndex(
    paths,
    root,
    database,
    mixedIndexAuditSql(undefined, history)
  );
  const match = result.match(
    /audit = "koed-mixed:([0-9a-f]{64}):([0-9a-f]{64}(?::[0-9]+){7})"/
  );
  const authority = result.match(/authority = "([0-9a-f]{64})"/);
  if (!match || !authority)
    throw new MigrationBlocked(
      "Koed could not verify the current index. Keep the current runtime."
    );
  const { fingerprint, ...coverage } = parseGgufAudit(match[2]!);
  return {
    database: match[1]!,
    authorityDigest: authority[1]!,
    indexDigest: fingerprint,
    coverage,
    ...(coverage.historical && canReuseLegacyGguf(history)
      ? { legacyGguf: "qwen3-0.6b-v1" as const }
      : {}),
    ...(history?.work && history.database === match[1]
      ? { legacy: history.revision }
      : {})
  };
}

export async function inspectMigrationIndex(
  paths: KoedServerPaths,
  root: string,
  database: string
) {
  const sql = `with active as materialized (
   select m.id,owner_user_id,memory_node_id,memory_event_id,message_id,curated_memory_assertion_id,
    source_hash,source_chunk_index,source_chunk_count,embedding_source_content_hash,embedding_input_hash,
    embedding_model,embedding_version,embedding_dimensions,model_artifact_hash,tokenizer,input_transform,
    pooling,normalization,local_processing_contract,visibility,input_token_count,v.embedding
   from public.memory_embeddings m
   left join public.memory_embeddings_1024 v on v.memory_embedding_id=m.id
   where m.invalidated_at is null and m.personal_deleted_at is null
 ), batches as (
   select left(id::text,3),sha256(convert_to(string_agg(
      encode(sha256(convert_to(jsonb_build_array(id,owner_user_id,memory_node_id,memory_event_id,message_id,
       curated_memory_assertion_id,source_hash,source_chunk_index,source_chunk_count,embedding_source_content_hash,
       input_token_count,embedding_input_hash,encode(sha256(vector_send(embedding)),'hex'))::text,'UTF8')),'hex'),'' order by id),'UTF8')) as digest
   from active group by 1
 )
 select 'koed-index:' || encode(sha256(convert_to(system_identifier::text || ':' || current_database() || ':' || (select oid::text from pg_catalog.pg_database where datname=current_database()),'UTF8')),'hex') || ':' ||
 (select encode(sha256(convert_to(coalesce(string_agg(encode(digest,'hex'),'' order by digest),''),'UTF8')),'hex') from batches) as proof
 from pg_catalog.pg_control_system()
 where not exists(select 1 from active where (
   embedding_model='${gguf.key}' and embedding_version='${gguf.key}' and embedding_dimensions=1024
   and model_artifact_hash='${gguf.defaultArtifactSha256}' and tokenizer='${gguf.tokenizer}'
   and input_transform='${gguf.inputTransform}' and pooling='last' and normalization='l2'
   and local_processing_contract='${localGgufEpoch}' and owner_user_id is not null
   and visibility='personal' and embedding is not null and abs(vector_norm(embedding)-1)<0.001
   and num_nonnulls(memory_node_id,memory_event_id,message_id,curated_memory_assertion_id)=1
   and input_token_count between 1 and 4096 and source_hash<>''
   and embedding_input_hash ~ '^[a-zA-Z0-9_-]{43}$' and embedding_source_content_hash ~ '^[a-zA-Z0-9_-]{43}$'
 ) is not true)
 and not exists(select 1 from active group by memory_node_id,memory_event_id,message_id,curated_memory_assertion_id
  having count(distinct source_hash)<>1 or count(distinct embedding_source_content_hash)<>1 or min(source_chunk_count)<>max(source_chunk_count)
   or count(*)<>min(source_chunk_count) or count(distinct source_chunk_index)<>count(*)
   or min(source_chunk_index)<>0 or max(source_chunk_index)<>count(*)-1)
 and not exists(select 1 from public.team_memory_semantic_items where embedding_state in ('embedded','processing'))
 and not exists(select 1 from public.pds_semantic_work_claims where work_class='memory_embedding'
    and state='active' and expires_at>now());`;
  const output = await queryStoppedIndex(paths, root, database, sql);
  const match = output.match(
    /proof = "koed-index:([a-f0-9]{64}):([a-f0-9]{64})"/
  );
  if (!match) throw new MigrationBlocked(unavailable);
  return { database: match[1]!, indexDigest: match[2]! };
}

export async function migrationPlan(
  paths: KoedServerPaths,
  env: NodeJS.ProcessEnv,
  catalog: NativeRuntimeCatalog,
  selected: Selection | null,
  reviewed?: {
    modelBytes: number;
    downloadBytes: number;
    requiredFreeBytes: number;
  }
) {
  const target = approved(catalog);
  const policy = embeddingPolicy(paths, env);
  const config = resolveKoedServerConfig(paths, env, { strict: true });
  if (
    !selected ||
    !target ||
    selected.pin.recipeId !== catalog.core.recipeId ||
    !("llamaCpp" in selected.pin.components) ||
    selected.pin.components.llamaCpp.version !== "b10514" ||
    gguf.defaultArtifactSha256 !==
      "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439" ||
    mlxCheckpointHash !==
      "6d23a30d0397710cf9cd3ee1b087ffd5b7dcd58630e4fdba372152a79a5a2d29"
  )
    throw new MigrationBlocked(
      "This release hasn’t verified the switch for this Mac and model."
    );
  if (
    policy !== "auto" ||
    config.dependencyMode !== "bundled-local" ||
    !canonicalProcessing(env) ||
    !standardMigrationDatabase(env) ||
    paths.modelsDir !== resolve(paths.koedHome, "models") ||
    [
      "KOED_HARDWARE_ACCELERATION",
      "KOED_EMBEDDING_ACCELERATION",
      "PRIVACY_RUNTIME_PROVIDER",
      "EMBEDDING_MODEL",
      "MODEL_KEY"
    ].some((k) => env[k]?.trim())
  )
    throw new MigrationBlocked(
      "Switching requires automatic processing and the standard local model and database."
    );
  assertMlxPolicy(env, policy);
  assertDirectoryChain(paths.koedHome, paths.modelsDir);
  if (
    nativeFileDigest(
      resolve(paths.modelsDir, "Qwen3-Embedding-0.6B-Q8_0.gguf"),
      ggufModelBytes
    ) !== gguf.defaultArtifactSha256
  )
    throw new MigrationBlocked(unavailable);
  const localRetrieval: LocalRetrieval = {
    version: 1,
    rule: localMlxRule,
    sourceSelection: selected.id,
    ...(await inspectMigrationIndex(
      paths,
      selected.root,
      env.POSTGRES_DB?.trim() || "koed"
    ))
  };
  // Bind the initial quote to consent. Once staging has begun, expected
  // changes in the cache must not invalidate that same quote.
  const coreNeeded = !nativePathExists(payloadRoot(paths, target));
  const modelBytes =
    reviewed?.modelBytes ??
    ((await mlxBundleStatus(mlxManifest(paths.modelsDir))).state === "installed"
      ? 0
      : mlxModelBytes);
  const downloadBytes =
    reviewed?.downloadBytes ??
    (coreNeeded ? target.archiveBytes : 0) + modelBytes;
  const requiredFreeBytes =
    reviewed?.requiredFreeBytes ??
    downloadBytes + (coreNeeded ? target.expandedBytes : 0) + 128 * 1024 * 1024;
  const planId = nativeDigest(
    canonicalArtifactJson({
      localRetrieval,
      target,
      policy,
      cpu: cpus()[0]?.model,
      darwin: release(),
      modelBytes,
      downloadBytes,
      requiredFreeBytes
    })
  );
  return {
    target,
    localRetrieval,
    planId,
    modelBytes,
    downloadBytes,
    requiredFreeBytes
  };
}

export async function previewMlxTransition(
  paths: KoedServerPaths,
  env: NodeJS.ProcessEnv,
  owner: Parameters<typeof withStoppedRuntime>[1]
): Promise<MlxTransition> {
  try {
    const catalog = getNativeRuntimeCatalog();
    if (!approved(catalog))
      return {
        allowed: false,
        reason: "This release hasn’t verified the switch on this Mac."
      };
    return await withStoppedRuntime(paths, owner, async () => {
      const { planId, downloadBytes, requiredFreeBytes } = await migrationPlan(
        paths,
        env,
        catalog,
        readNativeSelection(paths, catalog)
      );
      const disk = statfsSync(paths.koedHome);
      if (disk.bavail * disk.bsize < requiredFreeBytes)
        return {
          allowed: false as const,
          downloadBytes,
          reason: `There isn’t enough space for MLX. Free up ${Math.ceil((requiredFreeBytes - disk.bavail * disk.bsize) / 1_000_000).toLocaleString()} MB on this Mac and try again.`
        };
      return {
        allowed: true as const,
        planId,
        downloadBytes,
        requiredFreeBytes
      };
    });
  } catch (error) {
    return {
      allowed: false,
      reason: error instanceof MigrationBlocked ? error.message : unavailable
    };
  }
}

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { MemoryApiClient } from "@koed-labs/mcp-server";
import {
  createDockerProcessExecutionBackend,
  createOwnedDockerNetwork,
  type ProcessExecutionAttestation
} from "@koed-labs/mcp-server/process-execution";
import {
  containerServiceProbes,
  containerServiceRegistryPins
} from "../benchmark/container-services.js";
import { createContainerDatabaseArchive } from "../benchmark/container-postgres-archive.js";
import * as deterministicEmbedding from "./deterministic-embedding.js";
import { immutableHash, type JsonValue } from "./core/hash.js";
import { restorePreparedCampaignArchive } from "./coordinator-dependencies.js";
import { normalizedImportSourceIdentity } from "./ingestion.js";
import {
  createLocalExperienceReplayProductAdapter,
  type LocalProductAdapterOptions
} from "./local-product-adapter.js";
import {
  OracleCampaignTemplateCache,
  oracleCampaignTemplateContentIdentity
} from "./oracle-campaign-template-cache.js";

const enabled = process.env.KOED_RUN_READY_CACHE_ROUNDTRIP === "1";
const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));

it.skipIf(!enabled)(
  "restores a ready campaign cache across independent controlled PostgreSQL services",
  async () => {
    const run = `koed-ready-cache-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const dockerBinary = "/usr/bin/docker";
    const labels = {
      "koed.benchmark.run": run,
      "koed.benchmark.job": "ready-cache-roundtrip",
      "koed.benchmark.component": "product-services",
      "koed.benchmark.service": "postgres",
      "koed.benchmark.task": "controlled-postgres-archives"
    };
    const output =
      process.env.KOED_READY_CACHE_ROUNDTRIP_DIRECTORY ??
      path.join(os.tmpdir(), "koed-ready-cache-roundtrip-receipts");
    await mkdir(output, { recursive: true, mode: 0o700 });
    const cacheDirectory = path.join(output, `${run}-cache`);
    const roots: string[] = [];
    const closers: (() => Promise<unknown>)[] = [];
    const cleanup: ProcessExecutionAttestation[] = [];
    const receipt: Record<string, unknown> = {
      schemaVersion: "koed-ready-cache-roundtrip-v1",
      run,
      success: false,
      cleanupConfirmed: false
    };
    const sourcePaths = [
      "packages/evals/src/experience-replay/ready-cache-roundtrip.integration.test.ts",
      "packages/evals/src/experience-replay/coordinator-dependencies.ts",
      "packages/evals/src/experience-replay/local-product-adapter.ts",
      "packages/evals/src/experience-replay/oracle-campaign-template-cache.ts",
      "packages/evals/src/experience-replay/database-templates.ts",
      "packages/evals/src/experience-replay/product-state.ts",
      "packages/evals/src/benchmark/container-postgres-archive.ts",
      "packages/mcp-server/src/process-execution.ts"
    ];
    const sourceHashes = async (): Promise<Record<string, string>> =>
      Object.fromEntries(
        await Promise.all(
          sourcePaths.map(
            async (file) =>
              [
                file,
                createHash("sha256")
                  .update(await readFile(path.join(repositoryRoot, file)))
                  .digest("hex")
              ] as const
          )
        )
      );
    const testedSourceSha256 = await sourceHashes();
    receipt.testedSourceSha256 = testedSourceSha256;
    receipt.sourceHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
      encoding: "utf8"
    }).trim();
    receipt.validationKind =
      "actual-product-api-and-postgres-with-deterministic-synthetic-embeddings-and-summaries; no-native-ai-client";
    const embeddingServices: deterministicEmbedding.DeterministicEmbeddingServiceHandle[] =
      [];
    const actualEmbeddingService =
      deterministicEmbedding.startDeterministicEmbeddingService;
    // Observe public metrics on the real deterministic HTTP service, without replacing it.
    vi.spyOn(
      deterministicEmbedding,
      "startDeterministicEmbeddingService"
    ).mockImplementation(async (input) => {
      const service = await actualEmbeddingService(input);
      embeddingServices.push(service);
      return service;
    });
    let phase = "network";
    try {
      const network = await createOwnedDockerNetwork({
        dockerBinary,
        namePrefix: run,
        labels
      });
      closers.push(() => network.close());
      const start = async () => {
        const directory = await mkdtemp(
          path.join(os.tmpdir(), "koed-ready-cache-")
        );
        roots.push(directory);
        const data = path.join(directory, "data");
        const passwordFile = path.join(directory, "password");
        await mkdir(data, { mode: 0o700 });
        const password = randomBytes(32).toString("hex");
        await writeFile(passwordFile, password, { mode: 0o600, flag: "wx" });
        const executable = "/usr/local/bin/docker-entrypoint.sh";
        const backend = await createDockerProcessExecutionBackend({
          dockerBinary,
          image: containerServiceRegistryPins.postgres,
          namePrefix: run,
          labels,
          executable,
          cwd: "/tmp",
          user: `${process.getuid!()}:${process.getgid!()}`,
          cpus: 1,
          memoryBytes: 1024 ** 3,
          pidsLimit: 128,
          network: network.name,
          publishPorts: [5432],
          postgresSocketTmpfs: true,
          mounts: [
            {
              source: data,
              target: "/var/lib/postgresql/data",
              readOnly: false
            },
            {
              source: passwordFile,
              target: "/services/secrets/postgres-password",
              readOnly: true
            }
          ],
          environmentAllowlist: [
            "PATH",
            "PGDATA",
            "POSTGRES_USER",
            "POSTGRES_DB",
            "POSTGRES_PASSWORD_FILE"
          ]
        });
        const owner = backend.spawn({
          executable,
          args: [
            "postgres",
            "-c",
            "max_connections=40",
            "-c",
            "shared_buffers=128MB"
          ],
          cwd: "/tmp",
          env: {
            PATH: "/usr/lib/postgresql/17/bin:/usr/local/bin:/usr/bin:/bin",
            PGDATA: "/var/lib/postgresql/data/data",
            POSTGRES_USER: "koed_eval",
            POSTGRES_DB: "koed_eval_fixture",
            POSTGRES_PASSWORD_FILE: "/services/secrets/postgres-password"
          }
        });
        owner.child.stdout.resume();
        owner.child.stderr.resume();
        const lifetime = new AbortController();
        let closing: Promise<void> | undefined;
        const close = () =>
          (closing ??= (async () => {
            lifetime.abort();
            cleanup.push(await owner.close());
          })());
        closers.push(close);
        const deadline = Date.now() + 60_000;
        let url: URL | undefined;
        while (Date.now() < deadline) {
          const state = await owner.inspect();
          const binding = state.ports["5432/tcp"]?.[0];
          if (state.running && binding?.hostIp === "127.0.0.1") {
            const candidate = new URL(
              `postgresql://127.0.0.1:${binding.hostPort}/koed_eval_fixture`
            );
            candidate.username = "koed_eval";
            candidate.password = password;
            try {
              await containerServiceProbes.postgres({
                url: candidate.toString(),
                pgvectorVersion:
                  containerServiceRegistryPins.postgres.pgvectorVersion
              });
              url = candidate;
              break;
            } catch {
              /* The owned PostgreSQL service is initializing. */
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!url) throw new Error("READY_CACHE_POSTGRES_READINESS_FAILED");
        url.username = "";
        url.password = "";
        return {
          id: (await owner.inspect()).id,
          close,
          postgres: { adminUrl: url.toString(), user: "koed_eval", password },
          databaseArchive: createContainerDatabaseArchive({
            dockerBinary,
            owner,
            signal: lifetime.signal,
            closeOwner: close,
            isClosed: () => closing !== undefined
          })
        };
      };
      const cache = await OracleCampaignTemplateCache.open({
        cacheDirectory,
        repositoryRoot: process.cwd()
      });
      const identity = {
        schema: "koed-ready-cache-synthetic-v1",
        corpusSha256: immutableHash([
          "cobalt deployment checkpoint",
          "saffron deployment checkpoint"
        ]),
        model: "deterministic-smoke"
      };
      const contentIdentity = oracleCampaignTemplateContentIdentity(identity);
      const sourceLcm = { calls: 0 };
      const targetLcm = { calls: 0 };
      const deterministicLcm =
        (counter: {
          calls: number;
        }): NonNullable<LocalProductAdapterOptions["runScheduledLcmJobs"]> =>
        async ({ repository, actor }) => {
          counter.calls += 1;
          const nodeIds: string[] = [];
          for (const scope of await repository.listPendingLcmDispatchScopes({
            ownerUserId: actor.userId
          })) {
            const created = await repository.createLcmNodes(actor, {
              visibility: scope.visibility,
              workClass: scope.workClass,
              force: true
            });
            nodeIds.push(
              ...created.leafNodeIds,
              ...(created.rollupNodeId ? [created.rollupNodeId] : [])
            );
          }
          for (const nodeId of nodeIds) {
            const node = await repository.getLcmNodeForSummarization(nodeId);
            if (!node) throw new Error("SYNTHETIC_LCM_NODE_MISSING");
            const summaryText = node.sourceItems
              .map((item) => item.text ?? "")
              .filter(Boolean)
              .join(" ");
            await repository.updateLcmNodeSummary({
              nodeId,
              summaryText,
              summaryModel: "deterministic-smoke",
              summaryPromptVersion: "smoke-v1",
              summaryTokenEstimate: summaryText.split(/\s+/u).length,
              summaryStructuredJson: {
                schema_version: "lcm-semantic-summary-v1",
                title: "Synthetic campaign summary",
                summary_text: summaryText,
                lexical_anchors: []
              },
              summaryStructuredSchemaVersion: "lcm-semantic-summary-v1"
            });
          }
          return {
            nodeIds,
            model: "deterministic-smoke",
            promptVersion: "smoke-v1",
            inputTokens: 0,
            outputTokens: 0
          };
        };
      const source = (taskDigest: string, marker: string) => {
        const sourceAttemptId = `oracle:relevant_full:${taskDigest}`;
        return {
          taskDigest,
          corpusAttestationSha256: immutableHash(marker),
          sourceAttemptId,
          recallQuery: `${marker} deployment checkpoint`,
          sanitizedSource: {
            normalizedItems: [
              `${marker} deployment checkpoint is the accepted approach`,
              "The shared verification message is complete.",
              `Captured stdout from /app/fixture_validate.sh: receipt-${marker}-42`
            ].map((content, sequence) => ({
              adapterName: "harbor-atif",
              adapterVersion: "1.0.0",
              sourceIdentity: normalizedImportSourceIdentity({
                taskDigest,
                sourceAttemptId,
                atifIdentity: `step:${marker}:${sequence}`,
                sequence
              }),
              atifIdentity: `step:${marker}:${sequence}`,
              sequence,
              stepId: sequence + 1,
              timestamp: null,
              type: "user_message",
              content
            })),
            manifest: {
              inputSha256: immutableHash(`input-${marker}`).slice(7),
              outputSha256: immutableHash(`output-${marker}`).slice(7),
              schemaVersion: "ATIF-v1.7",
              allowedFieldCounts: {},
              removedFieldCounts: {},
              redactionCounts: {},
              limitUsage: {},
              cutoffAttested: true,
              rejectionReason: null
            },
            trajectory: { agent: { name: "codex", version: "synthetic" } },
            canonicalJson: "{}"
          } as never
        };
      };
      const taskA = immutableHash("synthetic-task-cobalt");
      const taskB = immutableHash("synthetic-task-saffron");
      phase = "source-start";
      const first = await start();
      const adapter = createLocalExperienceReplayProductAdapter({
        runId: run,
        mode: "smoke",
        postgres: first.postgres,
        databaseArchive: first.databaseArchive,
        runScheduledLcmJobs: deterministicLcm(sourceLcm),
        lcmSummaryConfig: {
          model: "deterministic-smoke",
          promptVersion: "smoke-v1"
        },
        readinessTimeoutMs: 60_000,
        readinessIntervalMs: 50
      });
      closers.push(() => adapter.close({ preserveTemplates: true }));
      phase = "ready-preparation-and-publication";
      const prepared = await cache.withLock(identity, () =>
        adapter.withCampaignTemplateLock(contentIdentity, async () => {
          const template = await adapter.prepareCampaignTemplate({
            corpusCollectionManifestSha256: immutableHash(
              "synthetic-corpus-collection"
            ),
            cachedContentIdentity: contentIdentity,
            replaceOrphanedCachedTemplate: true,
            sources: [source(taskA, "cobalt"), source(taskB, "saffron")]
          });
          expect(template.attestation.readiness.ready).toBe(true);
          expect(template.attestation.campaignProjects).toHaveLength(2);
          await cache.publishArchive({
            identity,
            databaseName: template.templateId,
            template: JSON.parse(JSON.stringify(template)) as JsonValue,
            exportDatabase: (archivePath) =>
              adapter.exportCachedCampaignTemplate(
                template,
                contentIdentity,
                archivePath
              )
          });
          return template;
        })
      );
      expect(sourceLcm.calls).toBeGreaterThan(0);
      expect(prepared.attestation.embedding.preparationCalls).toBeGreaterThan(
        0
      );
      const sourceClone = await adapter.cloneForReplay(prepared, taskA);
      const sourceAuthorization = sourceClone.authorization;
      const sourceCaller = sourceClone.callerConversation?.sessionId;
      const sourcePool = new pg.Pool({
        connectionString: sourceClone.databaseUrl
      });
      try {
        const sourceRows = await sourcePool.query<{ content: string }>(
          "SELECT raw_text AS content FROM conversation_items ORDER BY raw_text"
        );
        receipt.sourceConversationContentSha256 = immutableHash(
          sourceRows.rows
        );
      } finally {
        await sourcePool.end();
        await sourceClone.close();
      }
      receipt.sourcePreparationLcmCalls = sourceLcm.calls;
      receipt.sourcePreparationEmbedding = embeddingServices[0]?.metrics();
      receipt.preparedRows = prepared.attestation.database.rows;
      phase = "source-close";
      await adapter.close({ preserveTemplates: true });
      await first.close();
      phase = "target-start";
      const second = await start();
      expect(second.id).not.toBe(first.id);
      const resumed = createLocalExperienceReplayProductAdapter({
        runId: `${run}-restored`,
        mode: "smoke",
        postgres: second.postgres,
        databaseArchive: second.databaseArchive,
        runScheduledLcmJobs: deterministicLcm(targetLcm),
        lcmSummaryConfig: {
          model: "deterministic-smoke",
          promptVersion: "smoke-v1"
        }
      });
      closers.push(() => resumed.close({ preserveTemplates: true }));
      phase = "cache-lookup-and-restore";
      const restoreStarted = performance.now();
      receipt.archive = (await cache.lookup(identity))?.archive;
      await restorePreparedCampaignArchive({
        product: resumed,
        cache,
        identity,
        template: {
          ...prepared,
          preparationCostUsd: 0,
          preparationCache: {
            disposition: "created",
            contentIdentity,
            physicalPreparationId: immutableHash(prepared.attestation)
          }
        }
      });
      const restored = prepared;
      receipt.restoreMilliseconds = Math.round(
        performance.now() - restoreStarted
      );
      expect(restored.sourceStateHash).toBe(prepared.sourceStateHash);
      expect(embeddingServices).toHaveLength(1);
      expect(targetLcm.calls).toBe(0);
      phase = "fresh-clone-and-project-evidence";
      const replay = await resumed.cloneForReplay(restored, taskA);
      try {
        expect(replay.authorization).not.toBe(sourceAuthorization);
        expect(replay.callerConversation?.sessionId).not.toBe(sourceCaller);
        expect(replay.telemetry?.().embeddings.calls).toBe(0);
        expect(embeddingServices).toHaveLength(2);
        expect(embeddingServices[1]?.metrics().calls).toBe(0);
        receipt.duplicatePreparationEmbeddingCalls =
          embeddingServices[1]?.metrics().calls;
        receipt.duplicatePreparationLcmCalls = targetLcm.calls;
        const selected = restored.attestation.campaignProjects!.find(
          (project) => project.taskDigest === taskA
        )!;
        const other = restored.attestation.campaignProjects!.find(
          (project) => project.taskDigest === taskB
        )!;
        const client = new MemoryApiClient({
          apiUrl: replay.api.url,
          authorizationProvider: () => Promise.resolve(replay.authorization)
        });
        const resolution = await client.resolvePersonalProjectRecall(
          replay.callerConversation!
        );
        expect(resolution.target.projects).toContainEqual({
          ownerUserId: replay.actor.userId,
          projectId: selected.project.canonicalProjectId
        });
        expect(resolution.target.projects).not.toContainEqual({
          ownerUserId: replay.actor.userId,
          projectId: other.project.canonicalProjectId
        });
        const result = (await replay.api.request({
          method: "POST",
          path: "/v1/memory/search",
          headers: { authorization: replay.authorization },
          body: {
            query: "cobalt deployment checkpoint",
            retrieval_scope: "personal",
            search_domain: "project",
            personal_selection: {
              version: 1,
              ownerUserId: replay.actor.userId,
              target: resolution.target,
              callerRepositoryContext: null
            },
            limit: 20,
            strict_limit: true
          }
        })) as { hits: Array<{ nodeId: string; sourceId: string }> };
        const selectedIds = new Set([
          ...selected.normalizedImport.projection.dispositions.map(
            (item) => item.eventId
          ),
          ...selected.readiness.summarizedLcmNodeIds
        ]);
        const otherIds = new Set([
          ...other.normalizedImport.projection.dispositions.map(
            (item) => item.eventId
          ),
          ...other.readiness.summarizedLcmNodeIds
        ]);
        expect(
          result.hits.some(
            (hit) =>
              selectedIds.has(hit.sourceId) || selectedIds.has(hit.nodeId)
          )
        ).toBe(true);
        expect(
          result.hits.some(
            (hit) => otherIds.has(hit.sourceId) || otherIds.has(hit.nodeId)
          )
        ).toBe(false);
        const artifact = (await replay.api.request({
          method: "POST",
          path: "/v1/memory/search",
          headers: { authorization: replay.authorization },
          body: {
            query: "Exact captured stdout from fixture_validate.sh",
            exact_hints: ["fixture_validate.sh"],
            retrieval_stage: "raw_fallback_search",
            include_event_context: true,
            retrieval_scope: "personal",
            search_domain: "project",
            personal_selection: {
              version: 1,
              ownerUserId: replay.actor.userId,
              target: resolution.target,
              callerRepositoryContext: null
            },
            limit: 5
          }
        })) as { hits: { summaryText: string }[] };
        expect(artifact.hits.map((hit) => hit.summaryText)).toContain(
          "Captured stdout from /app/fixture_validate.sh: receipt-cobalt-42"
        );
        expect(JSON.stringify(artifact.hits)).not.toContain(
          "receipt-saffron-42"
        );
        receipt.exactScopedArtifactValidated = true;
        const pool = new pg.Pool({ connectionString: replay.databaseUrl });
        try {
          const rows = await pool.query<{ content: string }>(
            "SELECT raw_text AS content FROM conversation_items ORDER BY raw_text"
          );
          const content = JSON.stringify(rows.rows);
          expect(content).toContain(
            "cobalt deployment checkpoint is the accepted approach"
          );
          expect(content).toContain(
            "saffron deployment checkpoint is the accepted approach"
          );
          receipt.restoredConversationContentSha256 = immutableHash(rows.rows);
          expect(receipt.restoredConversationContentSha256).toBe(
            receipt.sourceConversationContentSha256
          );
        } finally {
          await pool.end();
        }
        receipt.projectScopeValidated = true;
        receipt.freshCallerAndToken = true;
        receipt.evidenceHitCount = result.hits.length;
      } finally {
        await replay.close();
      }
      receipt.sourceStateHash = prepared.sourceStateHash;
      receipt.independentContainerIds = [first.id, second.id];
      receipt.success = true;
    } catch (error) {
      receipt.failedPhase = phase;
      receipt.errorName = error instanceof Error ? error.name : "UnknownError";
      throw error;
    } finally {
      vi.restoreAllMocks();
      let closed = true;
      for (const close of [...closers].reverse()) {
        try {
          await close();
        } catch {
          closed = false;
        }
      }
      if (closed)
        await Promise.all(
          roots.map((root) => rm(root, { recursive: true, force: true }))
        );
      else receipt.preservedDirectories = roots;
      const containers = execFileSync(
        dockerBinary,
        [
          "ps",
          "--all",
          "--quiet",
          "--filter",
          `label=koed.benchmark.run=${run}`
        ],
        { encoding: "utf8" }
      ).trim();
      const networks = execFileSync(
        dockerBinary,
        [
          "network",
          "ls",
          "--quiet",
          "--filter",
          `label=koed.benchmark.run=${run}`
        ],
        { encoding: "utf8" }
      ).trim();
      receipt.cleanup = cleanup;
      receipt.cleanupConfirmed = closed && !containers && !networks;
      receipt.testedSourcesUnchanged =
        immutableHash(await sourceHashes()) ===
        immutableHash(testedSourceSha256);
      await writeFile(
        path.join(output, `${run}.json`),
        `${JSON.stringify(receipt, null, 2)}\n`,
        { mode: 0o600, flag: "wx" }
      );
      expect(receipt.cleanupConfirmed).toBe(true);
      expect(receipt.testedSourcesUnchanged).toBe(true);
    }
  },
  240_000
);

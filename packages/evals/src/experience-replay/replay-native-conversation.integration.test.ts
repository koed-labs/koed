import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "@koed-labs/db";
import { createLocalTestKeyEnvelopeEncryptionProvider } from "@koed-labs/shared";
import {
  LocalAiRuntimeClient,
  startLocalAiRuntime
} from "@koed-labs/mcp-server/runtime-contracts";
import {
  MemoryToolExecutor,
  type MemoryToolExecutorServices
} from "../../../mcp-server/src/memory-tool-executor.js";
import { startProductApiProcess } from "./product-api-process.js";
import { startBenchmarkBridge } from "./bridge.js";
import {
  startDeterministicEmbeddingService,
  deterministicEmbeddingVector
} from "./deterministic-embedding.js";
import { createReplayNativeConversationRegistrar } from "./replay-native-conversation.js";

// Opt in only to a task-owned disposable PostgreSQL database.
const databaseUrl = process.env.KOED_REPLAY_NATIVE_CONVERSATION_DATABASE_URL;

describe.skipIf(!databaseUrl)(
  "native replay Conversation API integration",
  () => {
    const pool = createDbPool({ connectionString: databaseUrl });
    const cleanup: Array<() => Promise<unknown>> = [];
    afterAll(async () => {
      for (const close of cleanup.reverse()) await close();
      await pool.end();
    });

    it("preserves source facts while native parent and child threads recall only their fixed Project, including queued and Global answers", async () => {
      await runDbMigrations(pool);
      const home = await mkdtemp(join(tmpdir(), "koed-native-registration-"));
      cleanup.push(() => rm(home, { recursive: true, force: true }));
      const cwd = join(home, "task");
      await mkdir(cwd);
      const pepper = "synthetic-native-registration-pepper";
      const key = Buffer.alloc(32, 83).toString("base64");
      const repo = createMemorySourceRepository(pool, {
        envelopeEncryptionProvider:
          createLocalTestKeyEnvelopeEncryptionProvider(key)
      });
      const user = await repo.createUser({
        email: `${randomUUID()}@example.test`
      });
      const foreign = await repo.createUser({
        email: `${randomUUID()}@example.test`
      });
      const actor = { userId: user.id };
      const token = `fixture-${randomUUID()}`;
      await repo.createApiToken({
        ownerUserId: user.id,
        name: "fixture",
        tokenHash: createHash("sha256")
          .update(`${pepper}${token}`)
          .digest("hex"),
        tokenPrefix: token.slice(0, 12)
      });
      const embedding = await startDeterministicEmbeddingService({
        token: "fixture",
        model: "qwen3-0.6b",
        dimensions: 1024
      });
      cleanup.push(() => embedding.close());
      const api = await startProductApiProcess({
        environment: {
          NODE_ENV: "test",
          DATABASE_URL: databaseUrl,
          API_TOKEN_PEPPER: pepper,
          API_DATA_ENCRYPTION_KEY: key,
          WORK_QUEUE_BACKEND: "local",
          CACHE_STORE: "memory",
          RATE_LIMIT_STORE: "memory",
          KOED_RUNTIME_MODE: "external",
          KOED_DEPLOYMENT_PROFILE: "personal_self_hosted",
          EMBEDDING_SERVICE_URL: embedding.url,
          EMBEDDING_SERVICE_TOKEN: embedding.token,
          EMBEDDING_MODEL: embedding.model
        }
      });
      cleanup.push(() => api.close());
      const authorization = `Bearer ${token}`;
      const request = (
        method: "GET" | "POST",
        path: string,
        body?: Parameters<typeof api.request>[0]["body"]
      ) =>
        api.request({
          method,
          path,
          headers: { authorization },
          ...(body === undefined ? {} : { body })
        });
      const project = await repo.createNamedPersonalProject(actor, {
        name: "Fixed task"
      });
      const otherProject = await repo.createNamedPersonalProject(actor, {
        name: "Other task"
      });
      const source = async (content: string, owner = actor) => {
        const session = await repo.createCapturedSession(owner, {
          externalSessionId: randomUUID(),
          sourceRuntime: "codex-cli",
          importObservedAt: new Date().toISOString(),
          cwd: "/unavailable/historical/source"
        });
        const event = await repo.createMemoryEvent(owner, {
          sessionId: session.id,
          projectId: "unassigned",
          actor: "user",
          visibility: "personal",
          eventType: "captured",
          rawEventType: "user_message",
          content,
          idempotencyKey: randomUUID()
        });
        const embeddable = await repo.getEmbeddableSource(
          "memory_event",
          event.id
        );
        await repo.replaceSourceEmbeddings({
          source: embeddable!,
          model: embedding.model,
          dimensions: 1024,
          version: embedding.model,
          modelArtifactHash: "a".repeat(64),
          tokenizer: "qwen3-embedding-0.6b-gguf",
          inputTransform: "qwen3-retrieval-document-v1",
          pooling: "last",
          normalization: "l2",
          chunks: [
            {
              vector: deterministicEmbeddingVector(content, 1024),
              chunkIndex: 0,
              chunkCount: 1,
              inputTokenCount: 8,
              sourceText: content
            }
          ]
        });
        return { session, event };
      };
      const intended = await source("decision FIXED_ORCHID_42");
      const unrelated = await source("decision OTHER_CEDAR_99");
      await source("decision FOREIGN_MAPLE_17", { userId: foreign.id });
      for (const [p, s] of [
        [project, intended],
        [otherProject, unrelated]
      ] as const)
        await request(
          "POST",
          `/v1/personal/projects/${p.projectId}/memberships`,
          { sessionId: s.session.id, expectedVersion: p.version }
        );
      const snapshot = async () => ({
        sessions: (
          await pool.query(
            "select to_jsonb(s) as value from sessions s where id = any($1::uuid[]) order by id",
            [[intended.session.id, unrelated.session.id]]
          )
        ).rows,
        events: (
          await pool.query(
            "select to_jsonb(e) as value from memory_events e where id = any($1::uuid[]) order by id",
            [[intended.event.id, unrelated.event.id]]
          )
        ).rows,
        embeddings: (
          await pool.query(
            "select to_jsonb(e) as value from memory_embeddings e where memory_event_id = any($1::uuid[]) order by id",
            [[intended.event.id, unrelated.event.id]]
          )
        ).rows,
        vectors: (
          await pool.query(
            "select to_jsonb(v) as value from memory_embeddings_1024 v join memory_embeddings e on e.id = v.memory_embedding_id where e.memory_event_id = any($1::uuid[]) order by e.id",
            [[intended.event.id, unrelated.event.id]]
          )
        ).rows
      });
      const original = await snapshot();
      const registrar = createReplayNativeConversationRegistrar({
        api,
        authorization,
        ownerUserId: user.id,
        canonicalProjectId: project.projectId,
        projectId: "fixture-task",
        projectCwd: cwd,
        cloneId: randomUUID(),
        historicalSessionIds: [intended.session.id, unrelated.session.id],
        expectedHistoricalSessionCount: 2
      });
      const observations: Array<{ domain: string | undefined; ids: string[] }> =
        [];
      const synthesize: NonNullable<
        MemoryToolExecutorServices["answerWithMemoryWorker"]
      > = async (payload, options) => {
        if (!options?.client)
          throw new Error("Missing production retrieval client");
        const result = await options.client.search({
          query: "decision",
          search_domain: options.searchDomain,
          retrieval_stage: "raw_fallback_search",
          include_event_context: true,
          limit: 20
        });
        const hits = result.hits as Array<{
          sourceId: string;
          summaryText: string;
        }>;
        observations.push({
          domain: options.searchDomain,
          ids: hits.map((hit) => hit.sourceId)
        });
        return {
          ...payload,
          markdown: hits.map((hit) => hit.summaryText).join("\n"),
          evidenceBundle: {
            ...payload.evidenceBundle,
            evidence: hits,
            retrieval: { evidenceCount: hits.length }
          },
          citations: [],
          retrieval: { evidenceCount: hits.length },
          localMemoryWorker: {
            jobId: randomUUID(),
            model: "deterministic-fixture",
            provider: "codex",
            promptVersion: "fixture",
            usedFallback: false
          }
        };
      };
      const environment = {
        KOED_HOME: home,
        MEMORY_API_URL: api.url,
        MEMORY_API_TOKEN: token,
        MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED: "false",
        MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED: "false",
        MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED: "false",
        MEMORY_HISTORICAL_IMPORT_ENABLED: "false",
        MEMORY_LCM_SUMMARY_SERVICE_ENABLED: "false"
      };
      const failedRequests: unknown[] = [];
      const originalFetch = globalThis.fetch;
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (...args) => {
          const response = await originalFetch(...args);
          if (!response.ok)
            failedRequests.push({
              url: String(args[0]),
              status: response.status,
              input: args[1]?.body,
              body: await response.clone().text()
            });
          return response;
        });
      cleanup.push(async () => fetchSpy.mockRestore());
      const runtime = await startLocalAiRuntime({
        environment,
        serviceFactory: async ({ apiClient }) => ({
          executor: new MemoryToolExecutor(apiClient, environment, {
            answerWithMemoryWorker: synthesize
          }),
          close: async () => {}
        })
      });
      cleanup.push(() => runtime.close());
      const bridge = await startBenchmarkBridge({
        runtimeClient: new LocalAiRuntimeClient(environment),
        projectCwd: cwd,
        trialWorkspaceRoot: home,
        identity: {
          runId: "fixture",
          trialId: "fixture",
          taskDigest: `sha256:${"a".repeat(64)}`,
          condition: "relevant"
        },
        nativeConversationRegistrar: registrar
      });
      cleanup.push(() => bridge.close());
      bridge.activate(120_000);
      const client = new Client(
        { name: "codex-mcp-client", version: "0.163.0" },
        {
          capabilities: {},
          versionNegotiation: { mode: { pin: "2026-07-28" } }
        }
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(bridge.url), {
          authProvider: { token: async () => bridge.token }
        })
      );
      cleanup.push(() => client.close());
      const native = randomUUID(),
        child = randomUUID();
      const call = (id: string, name: string, args: Record<string, unknown>) =>
        client.callTool({ name, arguments: args, _meta: { threadId: id } });
      const calls = await Promise.all(
        [native, child].map((id) =>
          call(id, "memory_answer", {
            query: "decision",
            delivery_mode: "blocking",
            response_detail: "with_evidence"
          })
        )
      );
      for (const result of calls) {
        if (result.isError) {
          const tasks = await pool.query<{ id: string }>(
            "select id from memory_answer_tasks where owner_user_id = $1",
            [user.id]
          );
          for (const task of tasks.rows)
            failedRequests.push(await repo.getMemoryAnswerTask(actor, task.id));
        }
        expect(
          result.isError,
          JSON.stringify({ result, failedRequests })
        ).not.toBe(true);
        expect(JSON.stringify(result)).toContain("FIXED_ORCHID_42");
        expect(JSON.stringify(result)).not.toContain("OTHER_CEDAR_99");
        expect(JSON.stringify(result)).not.toContain("FOREIGN_MAPLE_17");
      }
      const pending = await call(native, "memory_answer", {
        query: "decision",
        delivery_mode: "non_blocking"
      });
      expect(pending.isError, JSON.stringify(pending)).not.toBe(true);
      const receipt = pending.structuredContent as { task_id: string };
      expect(receipt.task_id).toBeTruthy();
      const completed = await call(native, "memory_answer_result", {
        task_id: receipt.task_id,
        wait: true
      });
      expect(completed.isError, JSON.stringify(completed)).not.toBe(true);
      expect(JSON.stringify(completed)).toContain("FIXED_ORCHID_42");
      const global = await call(native, "memory_answer", {
        query: "decision",
        search_domain: "global",
        delivery_mode: "blocking",
        response_detail: "with_evidence"
      });
      expect(global.isError, JSON.stringify(global)).not.toBe(true);
      expect(JSON.stringify(global)).toContain("OTHER_CEDAR_99");
      expect(JSON.stringify(global)).not.toContain("FOREIGN_MAPLE_17");
      const conflict = await call(native, "memory_answer", {
        query: "decision",
        conversation_id: child
      });
      expect(conflict.isError).toBe(true);
      await expect(
        registrar({
          externalSessionId: intended.session.externalSessionId!,
          sourceRuntime: "codex-cli"
        })
      ).rejects.toThrow("captured source");
      for (const state of [
        "ordinary",
        "other_runtime",
        "pending",
        "invalidated",
        "deleted"
      ] as const) {
        const preexisting = await repo.createCapturedSession(actor, {
          externalSessionId: randomUUID(),
          sourceRuntime:
            state === "other_runtime" ? "claude-code" : "codex-cli",
          importObservedAt: new Date().toISOString(),
          metadata: { sourceKind: "protected-existing", state }
        });
        if (state === "pending")
          await pool.query(
            "insert into personal_source_bindings(owner_user_id,originating_deployment_id,originating_device_id,source_logical_session_id,local_session_id) values($1,'fixture','fixture',$2,$3)",
            [user.id, randomUUID(), preexisting.id]
          );
        if (state === "invalidated")
          await pool.query(
            "update sessions set invalidated_at=now() where id=$1",
            [preexisting.id]
          );
        if (state === "deleted")
          await pool.query(
            "update sessions set personal_deleted_at=now(),personal_deleted_by_user_id=$2 where id=$1",
            [preexisting.id, user.id]
          );
        const before = (
          await pool.query(
            "select to_jsonb(s) as value from sessions s where id=$1",
            [preexisting.id]
          )
        ).rows;
        await expect(
          registrar({
            externalSessionId: preexisting.externalSessionId!,
            sourceRuntime: "codex-cli"
          })
        ).rejects.toThrow("cannot adopt");
        expect(
          (
            await pool.query(
              "select to_jsonb(s) as value from sessions s where id=$1",
              [preexisting.id]
            )
          ).rows
        ).toEqual(before);
      }
      const resolutions = await Promise.all(
        [native, child].map((externalSessionId) =>
          request("POST", "/v1/personal/projects/resolve-recall", {
            externalSessionId,
            sourceRuntime: "codex-cli"
          })
        )
      );
      for (const resolution of resolutions)
        expect(resolution).toMatchObject({
          target: {
            projects: [{ ownerUserId: user.id, projectId: project.projectId }]
          }
        });
      expect(resolutions[0]).not.toEqual(resolutions[1]);
      expect(await snapshot()).toEqual(original);
      expect(
        observations
          .filter((row) => row.domain !== "global")
          .every(
            (row) =>
              row.ids.includes(intended.event.id) &&
              !row.ids.includes(unrelated.event.id)
          )
      ).toBe(true);
    }, 120_000);
  }
);

import { DatabaseSync } from "node:sqlite";
import { utimesSync, renameSync, appendFileSync } from "node:fs";
import {
  readAiClientConnections,
  setGrokBuildHistory
} from "@koed-labs/shared/ai-client-connections";
import { registerHistoricalImportRoutes } from "../../../apps/api/src/memory/historical-import-routes.js";
import { createGrokBuildHistoricalProvider } from "../src/grok-build-historical-import.js";
import { execFileSync } from "node:child_process";
import {
  installGrokBuildRegistrations,
  removeGrokBuildRegistrations
} from "../../koed-server/src/grok-build-integration.js";
import {
  activeGrokBuildRegistration,
  grokBuildSignals
} from "../src/grok-build-signals.js";
import { grokBuildExternalSessionId } from "../src/grok-build-events.js";
import { grokBuildTranscriptPath } from "../src/grok-build-transcript.js";
import { drainGrokBuildInbox } from "../src/grok-build-watcher.js";
import { exampleTurn, localTurn } from "./grok-build-fixtures.js";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createLocalTestKeyEnvelopeEncryptionProvider,
  personalSourceContextStateSchema,
  type MemoryAnswerTask
} from "@koed-labs/shared";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations
} from "@koed-labs/db";
import {
  ensureDeviceIdentity,
  resolveKoedServerPaths
} from "@koed-labs/server";
import {
  grantAiClientConnection,
  readAntigravityLiveCaptureConsent
} from "@koed-labs/shared/ai-client-connections";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  serveStdio,
  type StdioServerHandle
} from "@modelcontextprotocol/server/stdio";
import {
  createAuthHelpers,
  createHashSecret
} from "../../../apps/api/src/auth/session.js";
import type { ApiRouteContext } from "../../../apps/api/src/server/context.js";
import { registerPersonalProjectRoutes } from "../../../apps/api/src/memory/personal-project-routes.js";
import { registerPersonalSourceContextRoutes } from "../../../apps/api/src/memory/personal-source-context-routes.js";
import { registerRecallRoutes } from "../../../apps/api/src/memory/recall-routes.js";
import { registerQuestionRoutes } from "../../../apps/api/src/memory/questions-routes.js";
import { registerCaptureRoutes } from "../../../apps/api/src/memory/capture-routes.js";
import { registerConversationSourceJournalRoutes } from "../../../apps/api/src/memory/conversation-source-journal-routes.js";
import { recordAntigravityCapture } from "../src/antigravity-capture-signals.js";
import * as antigravitySessionList from "../src/antigravity-session-list.js";
import { antigravityCaptureRegistrationContext } from "../src/capture-repository-context.js";
import { MemoryApiClient } from "../src/index.js";
import { LocalRecallMemoryApiClient } from "../src/local-recall-client.js";
import {
  createKoedMcpServer,
  type KoedMcpRuntimeClient
} from "../src/mcp-server-factory.js";
import {
  MemoryToolExecutor,
  type MemoryToolExecutorServices
} from "../src/memory-tool-executor.js";

vi.mock("node-pty", () => ({
  spawn: () => {
    throw new Error("Unexpected terminal launch in Project recall fixture");
  }
}));

// Opt in to an isolated database. This fixture never creates or drops databases.
const databaseUrl = process.env.KOED_PROJECT_RECALL_TEST_DATABASE_URL;
const pepper = "synthetic-project-recall-e2e-pepper";
type Hit = { sourceId: string; summaryText: string };
// The integration exercises API dependencies without adding them to MCP runtime dependencies.
const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url)
);
const Fastify = apiRequire("fastify") as unknown as () => Parameters<
  typeof registerRecallRoutes
>[0];
const cookie = apiRequire("@fastify/cookie") as unknown as Parameters<
  ReturnType<typeof Fastify>["register"]
>[0];

describe.skipIf(!databaseUrl)(
  "authenticated current-Conversation Project recall",
  () => {
    const pool = createDbPool({ connectionString: databaseUrl });
    const repositoryOptions = {
      envelopeEncryptionProvider: createLocalTestKeyEnvelopeEncryptionProvider(
        Buffer.alloc(32, 117).toString("base64")
      )
    };
    let scratchRoot: string;
    let home: string;
    let app: ReturnType<typeof Fastify>;
    let base: string;
    const finalResponses: Array<{ status: number; body: unknown }> = [];
    const connections: Array<{ client: Client; server: StdioServerHandle }> =
      [];
    const fetchHttp = globalThis.fetch;
    const vector = Array<number>(1024).fill(0);
    vector[0] = 1;

    async function embed(
      repo: ReturnType<typeof createMemorySourceRepository>,
      eventId: string,
      content?: string
    ) {
      const embeddable = await repo.getEmbeddableSource(
        "memory_event",
        eventId
      );
      expect(embeddable).not.toBeNull();
      await repo.replaceSourceEmbeddings({
        source: embeddable!,
        model: "qwen3-0.6b",
        dimensions: 1024,
        version: "qwen3-0.6b",
        modelArtifactHash: "a".repeat(64),
        tokenizer: "qwen3-embedding-0.6b-gguf",
        inputTransform: "qwen3-retrieval-document-v1",
        pooling: "last",
        normalization: "l2",
        chunks: [
          {
            vector,
            chunkIndex: 0,
            chunkCount: 1,
            inputTokenCount: 8,
            sourceText: content ?? embeddable!.text
          }
        ]
      });
    }
    beforeAll(async () => {
      scratchRoot = realpathSync(
        mkdtempSync(join(tmpdir(), "koed-project-recall-e2e-"))
      );
      home = join(scratchRoot, "koed");
      mkdirSync(home, { mode: 0o700 });
      vi.stubEnv(
        "KOED_DEVICE_PROOF_DIR",
        join(scratchRoot, "koed-proof-root", "proof")
      );
      vi.stubEnv("DATABASE_URL", databaseUrl!);
      vi.stubEnv("KOED_HOME", home);
      vi.stubEnv("KOED_DEPLOYMENT_PROFILE", "developer");
      vi.stubEnv("API_TOKEN_PEPPER", pepper);
      vi.stubEnv(
        "EMBEDDING_SERVICE_URL",
        "http://embedding.project-recall.fixture"
      );
      vi.stubEnv("EMBEDDING_MODEL", "qwen3-0.6b");
      vi.stubGlobal(
        "fetch",
        (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (
            String(input).startsWith("http://embedding.project-recall.fixture")
          )
            return Promise.resolve(
              Response.json({
                model: "qwen3-0.6b",
                dimensions: 1024,
                vectors: [vector],
                measuredTokens: 5
              })
            );
          return fetchHttp(input, init);
        }
      );
      await runDbMigrations(pool);
      const repo = createMemorySourceRepository(pool, repositoryOptions);
      app = Fastify();
      app.addHook("onSend", async (request, reply, payload) => {
        if (request.url === "/v1/memory/questions/final")
          finalResponses.push({
            status: reply.statusCode,
            body:
              typeof payload === "string"
                ? (JSON.parse(payload) as unknown)
                : payload
          });
        return payload;
      });
      app.setErrorHandler((error, _request, reply) => {
        const failure = error as Error & { statusCode?: number; code?: string };
        return reply
          .status(failure.statusCode ?? 500)
          .send({ error: failure.message, code: failure.code });
      });
      await app.register(cookie);
      const context = {
        requireRepository: () => repo,
        auth: createAuthHelpers(() => repo, {
          hashSecret: createHashSecret(pepper),
          cookieSecure: false
        }),
        config: {
          deploymentProfile: "developer",
          koedHome: home,
          embeddingModel: "qwen3-0.6b",
          apiTokenPepper: pepper,
          teamCollaborationEnabled: false
        },
        capture: {
          resolveCapturePolicyForRequest: (
            repository: typeof repo,
            actor: { userId: string },
            input: Parameters<typeof repo.getEffectiveCapturePolicy>[1]
          ) => repository.getEffectiveCapturePolicy(actor, input),
          scheduleProjectedMemoryEventProcessing: async (
            _repo: unknown,
            _actor: unknown,
            scopes: Array<{ eventId: string; includeInEmbedding: boolean }>
          ) => {
            for (const scope of scopes)
              if (scope.includeInEmbedding) await embed(repo, scope.eventId);
          },
          rejectUnsupportedCapturePolicy: () => {}
        },
        internalServices: { fetch: globalThis.fetch },
        rateLimit: {
          memoryRead: async () => {},
          memoryWrite: async () => {},
          memoryRecall: async () => {},
          sourceJournal: async () => {},
          aiClientControl: async () => {}
        }
      } as unknown as ApiRouteContext;
      registerPersonalProjectRoutes(app, context);
      registerPersonalSourceContextRoutes(app, context);
      registerRecallRoutes(app, context);
      registerQuestionRoutes(app, context);
      registerCaptureRoutes(app, context);
      registerConversationSourceJournalRoutes(app, context);
      registerHistoricalImportRoutes(app, context);
      app.get("/v1/memory/local-agent-settings", async (request) => {
        await context.auth.authenticateApiToken(request);
        return { settings: [] };
      });
      base = await app.listen({ host: "127.0.0.1", port: 0 });
    }, 120_000);

    afterAll(async () => {
      for (const pair of connections) {
        await pair.client.close();
        await pair.server.close();
      }
      await app?.close();
      await pool.end();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      if (scratchRoot) rmSync(scratchRoot, { recursive: true, force: true });
    });

    function fixtureRuntime(
      executor: MemoryToolExecutor,
      hold: () => boolean = () => false
    ): KoedMcpRuntimeClient {
      const tasks = new Map<string, MemoryAnswerTask>();
      return {
        capabilities: async () => ({
          protocolVersion: 1,
          supportedTools: ["memory_answer"],
          curatedMemoryIntakeAvailable: false
        }),
        callTool: (name, input, context, signal) =>
          executor.execute(name, input, context, signal),
        startMemoryAnswerTask: async (
          input,
          callerContext,
          invocationKey,
          signal
        ) => {
          const result = hold()
            ? null
            : await executor.execute(
                "memory_answer",
                input,
                callerContext,
                signal
              );
          const task = {
            id: randomUUID(),
            status: result ? "completed" : "accepted",
            version: 1,
            invocationKey: invocationKey ?? null,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            result
          } as MemoryAnswerTask;
          tasks.set(task.id, task);
          return task;
        },
        getMemoryAnswerTask: async (id) => {
          const task = tasks.get(id);
          if (!task) throw new Error("Unknown fixture task.");
          return task;
        },
        cancelMemoryAnswerTask: async (id) => {
          const task = tasks.get(id);
          if (task?.status !== "accepted")
            throw new Error("Expected a pending fixture task");
          const cancelled = {
            ...task,
            status: "cancelled" as const,
            version: task.version + 1
          };
          tasks.set(id, cancelled);
          return cancelled;
        }
      };
    }

    function testSynthesis(observed: Hit[][]) {
      // Replace only AI Client synthesis. Retrieval, selection and persistence use HTTP.
      const synthesize: NonNullable<
        MemoryToolExecutorServices["answerWithMemoryWorker"]
      > = async (payload, options) => {
        if (!options?.client)
          throw new Error("Expected production retrieval client");
        const result = await options.client.search({
          query: "decision",
          search_domain: "project",
          retrieval_stage: "raw_fallback_search",
          include_event_context: true,
          limit: 20
        });
        const hits = result.hits as Hit[];
        observed.push(hits);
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
      return synthesize;
    }

    // Exercise the actual journal and the same restricted review as Desktop.
    // The Desktop tests cover local checkout age and remote selection.
    async function verifyGrokHistoryMembership(
      repo: ReturnType<typeof createMemorySourceRepository>,
      actor: { userId: string },
      sessionId: string,
      folder: string,
      artifactId: string
    ) {
      const evidence = async () =>
        (
          await repo.getPersonalFolderHintEvidence(actor, {
            sessionIds: [sessionId]
          })
        ).evidence[0]!;
      const original = (await repo.getPersonalSourceContext(actor, sessionId))
        .context;
      const first = await evidence();
      expect(first).toMatchObject({
        gitInferenceEligibility: true,
        firstConversationAt: "2026-01-05T09:00:00.000Z",
        recordingDeviceProvenance: "assumed-local-import",
        recordedCwd: folder,
        importAuthority: { artifactId }
      });
      // A committed live turn or an uncommitted history record cannot
      // substitute for the first imported user message.
      const {
        rows: [cursor]
      } = await pool.query<{ source_line: number }>(
        "select source_line from conversation_source_consumer_cursors where artifact_id=$1 and consumer_kind='canonical_historical'",
        [artifactId]
      );
      const setLine = (line: number) =>
        pool.query(
          "update conversation_source_consumer_cursors set source_line=$2 where artifact_id=$1 and consumer_kind='canonical_historical'",
          [artifactId, line]
        );
      await setLine(0);
      await expect(evidence()).resolves.toMatchObject({
        firstConversationAt: null,
        gitInferenceEligibility: false
      });
      await setLine(cursor!.source_line);
      const repository = {
        kind: "portable_repository",
        key: "gr_" + randomUUID(),
        root: folder,
        branch: "main",
        checkoutId: "checkout",
        originatingDeviceId: first.importAuthority!.deviceId,
        selectedRemote: "origin",
        anchorDisplay: "example.test/history",
        reason: "origin"
      } as const;
      await repo.createCapturedSession(actor, {
        externalSessionId: randomUUID(),
        repositoryIdentity: repository
      });
      const preview = () =>
        repo.previewPersonalSourceCorrection(actor, sessionId, {
          axis: "git",
          action: "set",
          expectedVersion: 1,
          repository,
          inferenceIntent: "assumed-local-import",
          localImportBasis: first.importAuthority!
        });
      await expect(preview()).rejects.toMatchObject({ statusCode: 409 });
      const project = await repo.createNamedPersonalProject(actor, {
        name: "Historical Git Project"
      });
      await repo.addPersonalProjectRepositoryRule(actor, project.projectId, {
        expectedVersion: project.version,
        repository
      });
      const { preview: review } = await preview();
      const apply = () =>
        repo.applyPersonalSourceCorrection(actor, sessionId, review.reviewId, {
          expectedVersion: 1
        });
      // A different directory invalidates the original journal fingerprint,
      // including when it changes between Preview and Apply.
      const setPath = (cwd: string) =>
        pool.query("update sessions set cwd=$2 where id=$1", [sessionId, cwd]);
      await setPath(folder + "-other");
      await expect(evidence()).resolves.toMatchObject({
        gitInferenceEligibility: false
      });
      await expect(apply()).rejects.toMatchObject({ statusCode: 409 });
      await setPath(folder);
      await apply();
      const { context } = await repo.getPersonalSourceContext(actor, sessionId);
      expect(context.folder).toEqual(original.folder);
      expect(context.git.original).toEqual(original.git.original);
      expect(context.git.original.state).toBe("unresolved");
      await expect(evidence()).resolves.toMatchObject({
        gitInferenceEligibility: false
      });
      const { target } = await repo.resolvePersonalProjectRecall(actor, {
        sessionId
      });
      expect(target.projects.map((p) => p.projectId)).toEqual([
        project.projectId
      ]);
    }

    it.skipIf(process.platform === "win32").each([
      ["cli", "cli"],
      ["desktop", "desktop"],
      ["cli", "desktop"],
      ["desktop", "cli"]
    ] as const)(
      "captures Grok Build %s and recalls only the calling Project through %s",
      async (source, destination) => {
        const repo = createMemorySourceRepository(pool, repositoryOptions);
        const actor = {
          userId: (
            await repo.createUser({ email: randomUUID() + "@example.test" })
          ).id
        };
        const apiToken = "fixture-" + randomUUID();
        await repo.createApiToken({
          ownerUserId: actor.userId,
          name: "Grok Build fixture",
          tokenHash: createHashSecret(pepper)(apiToken),
          tokenPrefix: apiToken.slice(0, 12)
        });
        async function connect(installation: "cli" | "desktop") {
          const profile = mkdtempSync(
            join(scratchRoot, "grok-" + installation + "-")
          );
          const environment = {
            KOED_HOME: home,
            HOME: profile,
            KOED_DEVICE_PROOF_DIR: process.env.KOED_DEVICE_PROOF_DIR,
            PATH: process.env.PATH,
            NODE_ENV: "test",
            KOED_GROK: installation
          };
          await ensureDeviceIdentity(resolveKoedServerPaths(environment), {
            environment
          });
          const hookPath = join(import.meta.dirname, "../dist/capture-hook.js");
          const spec = {
            installation,
            profile,
            mcp: {
              command: process.execPath,
              args: [join(import.meta.dirname, "../dist/cli.js")],
              env: { KOED_HOME: home, KOED_GROK: installation }
            },
            hookCommand: hookPath
          };
          expect(
            (
              await installGrokBuildRegistrations(
                home,
                [spec],
                async () => true
              )
            ).ok
          ).toBe(true);
          const registration = activeGrokBuildRegistration(home, installation)!;
          expect(registration).toBeTruthy();
          const inbox = grokBuildSignals(home, registration);
          const hook = (event: unknown) =>
            z.record(z.string(), z.unknown()).parse(
              JSON.parse(
                execFileSync(
                  process.execPath,
                  [
                    hookPath,
                    "--source=grok-build-" + installation,
                    "--koed-home",
                    home
                  ],
                  {
                    input: JSON.stringify(event),
                    encoding: "utf8",
                    env: environment
                  }
                )
              )
            );
          const client = new LocalRecallMemoryApiClient(
            { apiUrl: base, apiToken },
            home,
            environment
          );
          const cli = installation === "cli";
          function start(folder: string, prompt: string, resume?: string) {
            const sessionId = resume ?? randomUUID(),
              turnId = randomUUID();
            const target = grokBuildTranscriptPath({
              ...registration,
              folder,
              sessionId
            })!;
            mkdirSync(join(target, ".."), { recursive: true });
            if (cli) {
              const dir = join(profile, "agent-host", "sessions", sessionId);
              mkdirSync(dir, { recursive: true });
              writeFileSync(
                join(dir, "meta.json"),
                JSON.stringify({
                  schemaVersion: 1,
                  origin: "host-native",
                  sessionId,
                  workspacePaths: [folder]
                })
              );
            }
            const common = cli
              ? {
                  session_id: sessionId,
                  sessionId,
                  promptId: turnId,
                  cwd: folder,
                  workspaceRoot: folder
                }
              : {
                  session_id: sessionId,
                  conversation_id: sessionId,
                  generation_id: turnId,
                  workspace_roots: [folder],
                  cursor_version: "3.34.23"
                };
            hook({
              ...common,
              ...(resume
                ? {
                    transcript_path: target,
                    ...(cli ? { transcriptPath: target } : {})
                  }
                : {}),
              hook_event_name: cli ? "UserPromptSubmit" : "beforeSubmitPrompt",
              prompt
            });
            const active = inbox.active(sessionId);
            if (!active) throw new Error("Missing Grok Build request");
            return {
              common,
              target,
              externalSessionId: grokBuildExternalSessionId(active)
            };
          }
          return {
            profile,
            spec,
            start,
            hook,
            cli,
            client,
            inbox,
            environment
          };
        }
        const captured = await connect(source);
        if (source === destination) {
          const { client, profile, cli } = captured;
          const read = () =>
            readAiClientConnections(home)!.clients["grok-build"]!;
          expect(read()[source]?.historyId).toBeUndefined();
          expect(setGrokBuildHistory(home, source, read().revision, true)).toBe(
            true
          );
          const historyId = read()[source]!.historyId!;
          const folder = join(profile, "older-project");
          const sessionId = randomUUID();
          const path = grokBuildTranscriptPath({
            installation: source,
            profile,
            folder,
            sessionId
          })!;
          // Native transcript times are rounded down to the minute.
          const created = Date.parse("2026-01-05T09:00:25Z");
          mkdirSync(join(path, ".."), { recursive: true });
          const original = cli
            ? localTurn("Monday, Jan 5, 2026, 10:00 AM (UTC+1)")
            : exampleTurn(true);
          writeFileSync(path, original);
          utimesSync(path, created / 1000, created / 1000);
          if (cli) {
            const dir = join(profile, "agent-host", "sessions", sessionId);
            mkdirSync(dir, { recursive: true });
            writeFileSync(
              join(dir, "meta.json"),
              JSON.stringify({
                sessionId,
                origin: "host-native",
                schemaVersion: 1,
                createdAtMs: created,
                updatedAtMs: created + 10000,
                workspacePaths: [folder]
              })
            );
          } else {
            const dir = join(
              profile,
              "../Library/Application Support/Cursor/User/globalStorage"
            );
            mkdirSync(dir, { recursive: true });
            const db = new DatabaseSync(join(dir, "state.vscdb"));
            db.exec(
              "create table if not exists composerHeaders(composerId,workspaceId,createdAt,lastUpdatedAt,isSubagent,value)"
            );
            const id = "a".repeat(32);
            db.prepare("insert into composerHeaders values(?,?,?,?,0,?)").run(
              sessionId,
              id,
              created,
              created + 10000,
              JSON.stringify({
                composerId: sessionId,
                isWorktree: false,
                workspaceIdentifier: {
                  id,
                  uri: { scheme: "file", path: folder }
                }
              })
            );
            db.close();
          }
          const admission = vi
            .spyOn(client, "historicalImportAdmission")
            .mockResolvedValue({ admitted: true });
          const provider = () =>
            createGrokBuildHistoricalProvider(
              client,
              home,
              source,
              historyId,
              new AbortController().signal
            );
          if (cli) {
            writeFileSync(
              path,
              localTurn("Monday, Jan 5, 2026, 9:00 AM (UTC+99)")
            );
            utimesSync(path, created / 1000, created / 1000);
            const [invalid] = provider().selectCandidates(
              await provider().discoverCandidates!(),
              new Date()
            );
            expect(
              await provider().processNextBatch({ selection: invalid! })
            ).toMatchObject({
              state: "skipped",
              diagnosticCode: "grok_history_invalid_timestamp"
            });
            writeFileSync(path, original);
            utimesSync(path, created / 1000, created / 1000);
          }
          const inventory = await provider().discoverCandidates!();
          const [selection] = provider().selectCandidates(
            inventory,
            new Date()
          );
          expect(selection).toBeDefined();
          let batch = await provider().processNextBatch({
            selection: selection!
          });
          expect(batch.selection.artifactId).toBeTruthy();
          const checkpoint = batch.selection;
          // Replay after a lost response must find the same signed snapshot.
          expect(
            (await provider().processNextBatch({ selection: selection! }))
              .selection.artifactId
          ).toBe(checkpoint.artifactId);
          for (
            let count = 0;
            count < 10 && batch.state === "progress";
            count++
          ) {
            batch = await provider().processNextBatch(batch);
          }
          expect(["source_exhausted", "completed"]).toContain(batch.state);
          const items = async () =>
            (
              await pool.query<{
                id: string;
                session_id: string;
                event_time: Date;
              }>(
                "select id, session_id, event_time from conversation_items where owner_user_id=$1 and source_transport='historical_import'",
                [actor.userId]
              )
            ).rows;
          expect(await items()).toHaveLength(2);
          await provider().processNextBatch({ selection: checkpoint });
          expect(await items()).toHaveLength(2);
          expect(
            setGrokBuildHistory(home, source, read().revision, false)
          ).toBe(true);
          await expect(provider().processNextBatch(batch)).rejects.toThrow(
            "grok_history_consent_changed"
          );
          const raw = await items();
          expect(raw.map((item) => item.event_time.toISOString())).toEqual([
            "2026-01-05T09:00:00.000Z",
            "2026-01-05T09:00:00.000Z"
          ]);
          const projected = await repo.projectPendingConversationItems(actor, {
            visibility: "personal",
            workClass: "historical_import_backfill",
            conversationItemIds: raw.map((row) => row.id),
            limit: 2
          });
          expect(projected.memoryEventScopes).toHaveLength(2);
          admission.mockRestore();
          await verifyGrokHistoryMembership(
            repo,
            actor,
            raw[0]!.session_id,
            folder,
            checkpoint.artifactId!
          );
          // A later live turn must append to the original Conversation.
          mkdirSync(folder, { recursive: true });
          const { common } = captured.start(folder, "Continue", sessionId);
          const next = exampleTurn(!cli, "Continue", "Done");
          if (cli) {
            writeFileSync(path + ".next", Buffer.concat([original, next]));
            renameSync(path + ".next", path);
          } else appendFileSync(path, next);
          captured.hook({
            ...common,
            transcript_path: path,
            ...(cli
              ? {
                  transcriptPath: path,
                  hook_event_name: "Stop",
                  reason: "end_turn",
                  lastAssistantMessage: "Done"
                }
              : { hook_event_name: "stop", status: "completed" })
          });
          expect(captured.inbox.completed()).toHaveLength(1);
          await drainGrokBuildInbox(
            client,
            captured.inbox,
            () => false,
            () => {
              throw new Error("Live resume failed");
            }
          );
          expect(
            (
              await pool.query(
                "select session_id from conversation_items where owner_user_id=$1 group by session_id having count(*)=4",
                [actor.userId]
              )
            ).rows
          ).toHaveLength(1);
          expect(await items()).toHaveLength(2);
        }
        const expectedSources: string[][] = [];
        const folders = [
          join(captured.profile, "project-a"),
          join(captured.profile, "project-b")
        ];
        for (const [index, folder] of folders.entries()) {
          mkdirSync(folder);
          const fact =
            "The decision is " + (index === 0 ? "ORCHID_42" : "LILAC_21");
          const { common, target, externalSessionId } = captured.start(
            folder,
            fact
          );
          writeFileSync(target, exampleTurn(!captured.cli, fact, "Recorded."));
          captured.hook({
            ...common,
            transcript_path: target,
            ...(captured.cli
              ? {
                  transcriptPath: target,
                  hook_event_name: "Stop",
                  reason: "end_turn",
                  lastAssistantMessage: "Recorded."
                }
              : { hook_event_name: "stop", status: "completed" })
          });
          expect(captured.inbox.completed()).toHaveLength(1);
          await drainGrokBuildInbox(
            captured.client,
            captured.inbox,
            () => false,
            () => {
              throw new Error("Grok Build upload failed");
            }
          );
          expect(captured.inbox.completed()).toHaveLength(0);
          const artifact =
            await repo.getConversationSourceArtifactByProviderIdentity(actor, {
              sourceKind: "grok-build-" + source,
              externalSessionId
            });
          if (!artifact) throw new Error("Missing journal");
          const events = await repo.listLcmGraphEvents(actor, {
            sessionId: artifact.sessionId,
            threadId: externalSessionId,
            includeContent: true
          });
          expect(events).toHaveLength(2);
          const sources = await pool.query<{ id: string }>(
            "select id from memory_events where owner_user_id=$1 and session_id=$2",
            [actor.userId, artifact.sessionId]
          );
          expect(sources.rows).toHaveLength(2);
          expectedSources.push(sources.rows.map((row) => row.id));

          const { context } = await repo.getPersonalSourceContext(
            actor,
            artifact.sessionId
          );
          if (context.folder.original.state !== "known")
            throw new Error("Missing original Folder");
          const project = await repo.createNamedPersonalProject(actor, {
            name: "Grok Project " + index
          });
          await repo.addPersonalProjectFolderRule(actor, project.projectId, {
            expectedVersion: project.version,
            folder: context.folder.original.value.reference
          });
        }

        // In the cross-installation cases, Recall must work after the original
        // grant is gone. Only the new installation may read its own live input.
        if (source !== destination) {
          expect(removeGrokBuildRegistrations(home, [captured.spec]).ok).toBe(
            true
          );
          expect(activeGrokBuildRegistration(home, source)).toBeNull();
        }
        const { client, environment, start, hook, cli, spec } =
          source === destination ? captured : await connect(destination);
        const observed: Hit[][] = [];
        const executor = new MemoryToolExecutor(
          client,
          {},
          { answerWithMemoryWorker: testSynthesis(observed) }
        );
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        let holdTask = false;
        const server = serveStdio(
          (context) =>
            createKoedMcpServer(context, {
              environment,
              runtimeClient: fixtureRuntime(executor, () => holdTask)
            }),
          { transport: serverTransport, legacy: "reject" }
        );
        const mcp = new Client(
          { name: "grok-build-test", version: "1" },
          {
            capabilities: {},
            versionNegotiation: { mode: { pin: "2026-07-28" } }
          }
        );
        connections.push({ client: mcp, server });
        await mcp.connect(clientTransport);
        for (const [index, folder] of folders.entries()) {
          const { common } = start(folder, "What was the decision?");
          const bind = (delivery_mode: "blocking" | "non_blocking") => {
            const tool_use_id = randomUUID();
            const options = {
              query: "decision",
              search_domain: "project",
              response_detail: "with_evidence",
              delivery_mode
            };
            const name = "koed__memory_answer";
            const change = hook({
              ...common,
              tool_use_id,
              ...(cli
                ? {
                    hook_event_name: "PreToolUse",
                    toolInputTruncated: false,
                    tool_name: name,
                    toolInput: { tool_name: name, tool_input: options }
                  }
                : {
                    hook_event_name: "preToolUse",
                    tool_name: "MCP:memory_answer",
                    tool_input: { ...options, bind_call: "current" }
                  })
            });
            const args = z.record(z.string(), z.unknown()).parse(
              cli
                ? (
                    change.hookSpecificOutput as {
                      updatedInput: { tool_input: unknown };
                    }
                  ).updatedInput.tool_input
                : change.updated_input
            );
            if (!cli)
              hook({
                ...common,
                tool_use_id,
                hook_event_name: "beforeMCPExecution",
                mcp_server_name: "koed",
                tool_name: "memory_answer",
                tool_input: JSON.stringify(args)
              });
            return args;
          };
          const asyncRecall = source !== destination;
          const args = bind(asyncRecall ? "non_blocking" : "blocking");
          const submitted = await mcp.callTool({
            name: "memory_answer",
            arguments: args
          });
          expect(submitted.isError, JSON.stringify(submitted)).not.toBe(true);
          const receipt = z.object({
            task_id: z.uuid(),
            status: z.enum(["pending", "completed"])
          });
          const { task_id, status } = receipt.parse(
            submitted.structuredContent
          );
          if (asyncRecall) {
            expect(status).toBe("pending");
            expect(JSON.stringify(submitted)).not.toMatch(/ORCHID_42|LILAC_21/);
          }
          const answer = asyncRecall
            ? await mcp.callTool({
                name: "memory_answer_result",
                arguments: { task_id, wait: true }
              })
            : submitted;
          expect(answer.structuredContent).toMatchObject({
            task_id,
            status: "completed"
          });
          expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
          const hits = observed.at(-1) ?? [];
          expect(hits.length).toBeGreaterThan(0);
          for (const hit of hits)
            expect(expectedSources[index]).toContain(hit.sourceId);
          const evidence = await mcp.callTool({
            name: "memory_answer_evidence",
            arguments: { task_id, source: 1 }
          });
          expect(evidence.isError, JSON.stringify(evidence)).not.toBe(true);
          const page = z
            .object({ type: z.literal("text"), text: z.string() })
            .parse(evidence.content[0]);
          expect(JSON.parse(page.text)).toMatchObject({
            task_id,
            source: 1,
            item: { sourceId: hits[0]!.sourceId }
          });
          expect(JSON.stringify(answer)).toContain(
            index === 0 ? "ORCHID_42" : "LILAC_21"
          );
          expect(JSON.stringify(answer)).not.toContain(
            index === 0 ? "LILAC_21" : "ORCHID_42"
          );
          expect(
            (await mcp.callTool({ name: "memory_answer", arguments: args }))
              .isError
          ).toBe(true);
          if (asyncRecall && index === 1) {
            holdTask = true;
            const pending = await mcp.callTool({
              name: "memory_answer",
              arguments: bind("non_blocking")
            });
            const { task_id: id, status: pendingStatus } = receipt.parse(
              pending.structuredContent
            );
            expect(pendingStatus).toBe("pending");
            expect(id).not.toBe(task_id);
            const cancelled = await mcp.callTool({
              name: "memory_answer_cancel",
              arguments: { task_id: id }
            });
            expect(cancelled.structuredContent).toMatchObject({
              status: "cancelled",
              task_id: id
            });
            const collected = await mcp.callTool({
              name: "memory_answer_result",
              arguments: { task_id: id }
            });
            expect(collected.structuredContent).toMatchObject({
              status: "cancelled",
              task_id: id
            });
            expect(JSON.stringify(collected)).not.toMatch(/ORCHID_42|LILAC_21/);
          }
        }
        expect(removeGrokBuildRegistrations(home, [spec]).ok).toBe(true);
        expect(activeGrokBuildRegistration(home, destination)).toBeNull();
      },
      120000
    );
    it.skipIf(process.platform === "win32").each([
      {
        surface: "app",
        sourceKind: "antigravity-app",
        sourceRuntime: "antigravity-app"
      },
      {
        surface: "cli",
        sourceKind: "antigravity",
        sourceRuntime: "antigravity-cli"
      }
    ] as const)(
      "resolves a new Antigravity $surface Conversation's Project without retaining its unfinished messages",
      async ({ surface, sourceKind, sourceRuntime }) => {
        const repo = createMemorySourceRepository(pool, repositoryOptions);
        const user = await repo.createUser({
          email: `first-turn-${randomUUID()}@example.test`
        });
        const actor = { userId: user.id };
        const apiToken = `fixture-${randomUUID()}`;
        await repo.createApiToken({
          ownerUserId: user.id,
          name: "New Antigravity Conversation",
          tokenHash: createHashSecret(pepper)(apiToken),
          tokenPrefix: apiToken.slice(0, 12)
        });
        const nativeHome = join(home, `antigravity-${surface}-profile`);
        const cwd = join(nativeHome, "active-folder");
        const nativeId = randomUUID();
        const logs = join(
          nativeHome,
          ".gemini",
          surface === "app" ? "antigravity" : "antigravity-cli",
          "brain",
          nativeId,
          ".system_generated",
          "logs"
        );
        mkdirSync(logs, { recursive: true });
        mkdirSync(cwd);
        const environment = {
          HOME: nativeHome,
          KOED_HOME: home,
          NODE_ENV: "test",
          PATH: process.env.PATH
        };
        const device = await ensureDeviceIdentity(
          resolveKoedServerPaths(environment),
          { environment }
        );
        expect(device.remoteOperationsAllowed, device.health).toBe(true);
        writeFileSync(
          join(home, "config", `antigravity-${surface}.json`),
          JSON.stringify({
            version: 1,
            surface,
            koedHome: home,
            home: nativeHome,
            executablePath: process.execPath,
            invocationScopeHook: true,
            startupFolderHook: true,
            node: process.execPath,
            electronAsNode: false,
            mcp: process.execPath,
            hook: process.execPath
          })
        );
        expect(
          grantAiClientConnection(
            home,
            sourceKind,
            0,
            new Date(Date.now() - 5000)
          )
        ).toBe(true);
        const consent = readAntigravityLiveCaptureConsent(home, sourceKind)!;
        const transcriptPath = join(logs, "transcript.jsonl");
        const payload = {
          conversationId: nativeId,
          cwd,
          workspacePaths: [cwd],
          transcriptPath
        };
        const hook = (extra: Record<string, unknown>) =>
          recordAntigravityCapture(
            home,
            nativeHome,
            consent.revision,
            { ...payload, ...extra },
            surface,
            environment
          );
        expect(await hook({ hookEventName: "SessionStart" })).toBe(true);
        const folderObservation = antigravityCaptureRegistrationContext(
          home,
          sourceKind,
          nativeId,
          cwd
        ).folderObservation;
        expect(folderObservation).toBeDefined();
        const prior = await repo.createCapturedSession(actor, {
          externalSessionId: randomUUID(),
          sourceRuntime,
          cwd,
          folderObservation
        });
        const { context: priorContext } = await repo.getPersonalSourceContext(
          actor,
          prior.id
        );
        if (priorContext.folder.original.state !== "known")
          throw new Error("Original Folder is unavailable");
        const project = await repo.createNamedPersonalProject(actor, {
          name: "Existing folder rule"
        });
        await repo.addPersonalProjectFolderRule(actor, project.projectId, {
          expectedVersion: project.version,
          folder: priorContext.folder.original.value.reference
        });
        const turn = {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date().toISOString(),
          content: "<USER_REQUEST>\nSynthetic first request\n</USER_REQUEST>"
        };
        writeFileSync(transcriptPath, JSON.stringify(turn) + "\n");
        expect(
          await hook({ hookEventName: "PreInvocation", invocationNum: 0 })
        ).toBe(true);
        const client = new LocalRecallMemoryApiClient(
          { apiUrl: base, apiToken },
          home,
          environment
        );
        const binding = {
          externalSessionId: nativeId,
          sourceRuntime
        } as const;
        await expect(
          client.resolvePersonalProjectRecall(binding)
        ).rejects.toMatchObject({ status: 404 });
        expect(await hook({ hookEventName: "PreToolUse" })).toBe(true);
        const list =
          surface === "cli"
            ? vi
                .spyOn(
                  antigravitySessionList,
                  "listAntigravitySessionFolderMetadata"
                )
                .mockResolvedValueOnce(
                  new Map([
                    [nativeId, { cwd: join(nativeHome, "different-folder") }]
                  ])
                )
                .mockResolvedValueOnce(new Map([[nativeId, { cwd }]]))
            : undefined;
        const resolution = await (async () => {
          try {
            if (list)
              await expect(
                client.resolvePersonalProjectRecall(binding)
              ).rejects.toMatchObject({ status: 404 });
            return await client.resolvePersonalProjectRecall(binding);
          } finally {
            list?.mockRestore();
          }
        })();
        const { artifact } = await client.lookupConversationSourceArtifact({
          sourceKind,
          externalSessionId: nativeId
        });
        expect(artifact).toMatchObject({
          sessionId: resolution.sessionId,
          providerCursorOffset: 0,
          providerCursorLine: 0
        });
        expect(resolution.target.projects).toEqual([
          { ownerUserId: user.id, projectId: project.projectId }
        ]);
        const captured = await pool.query<{ count: number }>(
          "select count(*)::int count from memory_events where session_id=$1",
          [resolution.sessionId]
        );
        expect(captured.rows[0]?.count).toBe(0);
      }
    );

    it.each([
      ["missing", "codex-cli"],
      ["reused", "codex-cli"],
      ["missing", "antigravity-cli"],
      ["reused", "antigravity-app"]
    ] as const)(
      "recovers %s-folder history and recalls an owner-checked Project union for %s",
      async (folderLifetime, sourceRuntime) => {
        const repo = createMemorySourceRepository(pool, repositoryOptions);
        const capturedPath = join(home, randomUUID(), "original-checkout");
        const identity = async () => {
          const user = await repo.createUser({
            email: `project-e2e-${randomUUID()}@example.test`
          });
          const token = `synthetic-${randomUUID()}`;
          await repo.createApiToken({
            ownerUserId: user.id,
            name: "Synthetic Project recall",
            tokenHash: createHash("sha256")
              .update(`${pepper}${token}`)
              .digest("hex"),
            tokenPrefix: token.slice(0, 12)
          });
          return { actor: { userId: user.id }, token };
        };
        const owner = await identity(),
          foreign = await identity();
        const request = async (
          method: "GET" | "POST",
          path: string,
          body?: Record<string, unknown>,
          token = owner.token
        ) =>
          app.inject({
            method,
            url: path,
            headers: { authorization: `Bearer ${token}` },
            ...(body === undefined ? {} : { payload: body })
          });
        const json = async (
          method: "GET" | "POST",
          path: string,
          body?: Record<string, unknown>
        ) => {
          const response = await request(method, path, body);
          expect(response.statusCode, response.body).toBe(200);
          return response.json<unknown>();
        };
        const readContext = async (sessionId: string) =>
          z
            .object({ context: personalSourceContextStateSchema })
            .parse(
              await json(
                "GET",
                `/v1/personal/sessions/${sessionId}/source-context`
              )
            ).context;
        // Historical admission uses the production repository, not a synthetic SQL identity.
        const source = async (
          content: string,
          externalSessionId = randomUUID(),
          actor = owner.actor
        ) => {
          const session = await repo.createCapturedSession(actor, {
            externalSessionId,
            sourceRuntime,
            importObservedAt: new Date().toISOString(),
            cwd: capturedPath
          });
          const event = await repo.createMemoryEvent(actor, {
            sessionId: session.id,
            projectId: "unassigned",
            actor: "user",
            visibility: "personal",
            eventType: "captured",
            rawEventType: "user_message",
            content,
            idempotencyKey: randomUUID()
          });
          await embed(repo, event.id, content);
          return { session, event };
        };
        const nativeId = randomUUID();
        const caller = await source("CALLER_ONLY", nativeId);
        const intended = await source("RECOVERED_DECISION_ORCHID_42");
        const bridge = await source("OVERLAPPING_DECISION_MAPLE_17");
        const unrelated = await source("UNRELATED_DECISION_CEDAR_99");
        const foreignSource = await source(
          "FOREIGN_DECISION",
          randomUUID(),
          foreign.actor
        );
        const empty = await source("UNASSIGNED_DECISION");
        const projects = await Promise.all(
          ["A", "B", "C"].map((name) =>
            repo.createNamedPersonalProject(owner.actor, { name })
          )
        );
        const [a, b, c] = projects;
        const organize = async (
          sessionId: string,
          edits: Array<{
            projectId: string;
            direct: boolean;
            excluded: boolean;
          }>
        ) => {
          const context = await readContext(sessionId);
          const current = await repo.listNamedPersonalProjects(owner.actor);
          return json(
            "POST",
            `/v1/personal/sessions/${sessionId}/organization`,
            {
              expectedContext: context,
              reviewedProjects: current
                .filter((p) => edits.some((e) => e.projectId === p.projectId))
                .map((p) => ({
                  projectId: p.projectId,
                  expectedVersion: p.version
                })),
              memberships: edits,
              corrections: []
            }
          );
        };
        const add = (projectId: string) => ({
          projectId,
          direct: true,
          excluded: false
        });
        const original = await readContext(intended.session.id);
        const originalEvent = await repo.getEmbeddableSource(
          "memory_event",
          intended.event.id
        );
        if (folderLifetime === "reused") {
          mkdirSync(capturedPath, { recursive: true });
          writeFileSync(
            join(capturedPath, "README.md"),
            "Unrelated replacement Folder.\n"
          );
        }
        await organize(caller.session.id, [
          add(a!.projectId),
          add(b!.projectId)
        ]);
        await organize(intended.session.id, [add(a!.projectId)]);
        await organize(bridge.session.id, [
          add(b!.projectId),
          add(c!.projectId)
        ]);
        await organize(unrelated.session.id, [add(c!.projectId)]);
        expect(await readContext(intended.session.id)).toEqual(original);
        expect(original.git.original).toMatchObject({
          state: "unresolved",
          reason: "historical_unresolved"
        });
        expect(original.folder.original).toMatchObject({
          state: "unresolved",
          reason: "historical_unresolved"
        });

        const client = new MemoryApiClient({
          apiUrl: base,
          apiToken: owner.token
        });
        const resolution = await client.resolvePersonalProjectRecall({
          externalSessionId: nativeId,
          sourceRuntime
        });
        expect(resolution.sessionId).toBe(caller.session.id);
        expect(
          resolution.target.projects.map((p) => p.projectId).sort()
        ).toEqual([a!.projectId, b!.projectId].sort());
        expect(
          await client.resolvePersonalProjectRecall({
            sessionId: caller.session.id
          })
        ).toEqual(resolution);
        await expect(
          client.resolvePersonalProjectRecall({ sessionId: empty.session.id })
        ).rejects.toThrow();
        await expect(
          client.resolvePersonalProjectRecall({
            sessionId: foreignSource.session.id
          })
        ).rejects.toThrow();
        const forged = await request(
          "POST",
          "/v1/personal/projects/resolve-recall",
          { sessionId: caller.session.id, ownerUserId: foreign.actor.userId }
        );
        expect(forged.statusCode).toBeGreaterThanOrEqual(400);
        expect(
          (
            await request(
              "POST",
              "/v1/personal/projects/resolve-recall",
              { externalSessionId: nativeId, sourceRuntime },
              foreign.token
            )
          ).statusCode
        ).toBeGreaterThanOrEqual(400);

        const observed: Hit[][] = [];
        const synthesize = testSynthesis(observed);
        const executor = new MemoryToolExecutor(
          client,
          {},
          { answerWithMemoryWorker: synthesize }
        );
        let activeSession = caller.session;

        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        const mcpServer = serveStdio(
          (context) =>
            createKoedMcpServer(context, {
              environment: {},
              ...(sourceRuntime === "codex-cli"
                ? {
                    callerContextResolver: () => ({
                      cwd: home,
                      conversation: { sessionId: activeSession.id }
                    })
                  }
                : {}),
              runtimeClient: fixtureRuntime(executor)
            }),
          { transport: serverTransport, legacy: "reject" }
        );
        const mcp = new Client(
          { name: "synthetic-project-recall-e2e", version: "1" },
          {
            capabilities: {},
            versionNegotiation: { mode: { pin: "2026-07-28" } }
          }
        );
        connections.push({ client: mcp, server: mcpServer });
        await mcp.connect(clientTransport);
        const ask = () =>
          mcp.callTool({
            name: "memory_answer",
            arguments: {
              query: "decision",
              search_domain: "project",
              response_detail: "with_evidence",
              ...(sourceRuntime === "codex-cli"
                ? {}
                : {
                    conversation_id: activeSession.externalSessionId,
                    conversation_source: sourceRuntime,
                    conversation_cwd: null
                  })
            }
          });
        const answer = await ask();
        expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
        expect(
          finalResponses.at(-1)?.status,
          JSON.stringify(finalResponses.at(-1))
        ).toBe(200);
        const ids = observed.at(-1)!.map((hit) => hit.sourceId);
        expect(ids).toContain(intended.event.id);
        expect(ids).toContain(bridge.event.id);
        expect(ids).not.toContain(unrelated.event.id);
        expect(ids).not.toContain(foreignSource.event.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(JSON.stringify(answer)).toContain(
          "RECOVERED_DECISION_ORCHID_42"
        );
        const history = z
          .object({
            questions: z.array(z.object({ id: z.uuid(), query: z.string() }))
          })
          .parse(await json("GET", "/v1/memory/questions"));
        const question = history.questions.find(
          (q: { query: string }) => q.query === "decision"
        );
        expect(question).toBeDefined();
        if (!question) throw new Error("Expected persisted Memory Answer");
        const persisted = await client.getQuestion(question.id);
        expect(JSON.stringify(persisted)).toContain(
          "RECOVERED_DECISION_ORCHID_42"
        );
        expect(JSON.stringify(persisted)).toContain(intended.event.id);
        expect(JSON.stringify(persisted)).toContain(bridge.event.id);
        expect(JSON.stringify(persisted)).not.toContain(
          "UNRELATED_DECISION_CEDAR_99"
        );
        expect(persisted).toMatchObject({
          question: {
            retrieval: {
              personal_selection: {
                version: 1,
                ownerUserId: owner.actor.userId,
                target: resolution.target
              }
            }
          }
        });
        for (const unavailable of [empty.session, foreignSource.session]) {
          activeSession = unavailable;
          const searchesBefore = observed.length;
          expect((await ask()).isError).toBe(true);
          expect(observed).toHaveLength(searchesBefore);
        }
        activeSession = caller.session;

        await organize(intended.session.id, [
          { projectId: a!.projectId, direct: false, excluded: true },
          add(c!.projectId)
        ]);
        expect((await ask()).isError).not.toBe(true);
        expect(finalResponses.at(-1)?.status).toBe(200);
        expect(observed.at(-1)!.map((hit) => hit.sourceId)).not.toContain(
          intended.event.id
        );
        const currentA = (
          await repo.listNamedPersonalProjects(owner.actor)
        ).find((p) => p.projectId === a!.projectId)!;
        const blocked = await request(
          "POST",
          `/v1/personal/projects/${a!.projectId}/memberships`,
          { sessionId: intended.session.id, expectedVersion: currentA.version }
        );
        expect(blocked.statusCode).toBe(409);
        expect(await readContext(intended.session.id)).toEqual(original);
        expect(
          await repo.getEmbeddableSource("memory_event", intended.event.id)
        ).toEqual(originalEvent);
      },
      120_000
    );
  }
);

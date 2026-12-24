import { createHash, randomBytes } from "node:crypto";
import {
  createDbPool,
  createMemorySourceRepository,
  runDbMigrations,
  type ActorContext,
  type MemorySourceRepository
} from "@koed-labs/db";
import {
  answerWithMemoryWorker,
  defaultConfig,
  MemoryApiClient,
  resolveMemoryAnswerWorkerConfig,
  type MemoryAnswerRetrievalClient,
  type MemoryAnswerWorkerResponse
} from "@koed-labs/mcp-server";
import {
  createEnvelopeEncryptionProviderFromEnvironment,
  resolveSupportedEmbeddingModelConfig
} from "@koed-labs/shared";
import { createEmbeddingWorkflow } from "@koed-labs/worker/embedding-workflow";
import { z } from "zod";
import { beamProductStateSchema } from "./product-state.js";
import {
  startProductApiProcess,
  type ProductApiHandle,
  type ProductApiJson
} from "../experience-replay/product-api-process.js";
import { assertLoopbackUrl } from "../experience-replay/isolation.js";
import { presentBenchmarkMemoryAnswer } from "../benchmark/memory-answer-presentation.js";
import {
  retrieveProductSourceSessions,
  validateSourceSessionMappings
} from "../reference-memory/retrieval-product.js";

export interface BeamHistoryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

export interface BeamSourceSessions {
  benchmarkId: string;
  transformation: string;
  sessions: {
    id: string;
    dateLabel?: string;
    messages: (BeamHistoryMessage & { speakerId?: string })[];
  }[];
}

export interface BeamCuratedSourceSession {
  id: string;
  dateLabel?: string;
  turns: (BeamHistoryMessage & {
    userEvidenceId?: string;
    agentEvidenceId?: string;
  })[];
}

export type BeamOwnerRequest = (
  method: "GET" | "POST" | "PATCH",
  route: string,
  body?: ProductApiJson
) => Promise<Record<string, unknown>>;

export interface BeamCuratedIntakeCheckpoint {
  completedSessions: number;
  proposed: number;
  accepted: number;
  unusableEvidence: number;
  reviews: unknown[];
}

export interface BeamProductOptions {
  directory: string;
  environment: NodeJS.ProcessEnv;
  history: BeamHistoryMessage[];
  sourceSessions?: BeamSourceSessions;
  restore?: {
    state: BeamProductState;
    restoreDatabase: (databaseUrl: string) => Promise<void>;
    enrichWithCuratedMemory?: boolean;
    curatedCheckpoint?: BeamCuratedIntakeCheckpoint;
  };
  runtimeDependencies?: {
    allowAttributedAgentNotes?: boolean;
    onMemoryAnswer?: (result: MemoryAnswerWorkerResponse) => Promise<void>;
    runLcmJobs?: (input: {
      repository: MemorySourceRepository;
      actor: ActorContext;
      scheduledEventIds: readonly string[];
    }) => Promise<unknown>;
    runCuratedIntake?: (input: {
      sessions: BeamCuratedSourceSession[];
      request: BeamOwnerRequest;
      checkpoint?: BeamCuratedIntakeCheckpoint;
      saveCheckpoint?: (
        checkpoint: BeamCuratedIntakeCheckpoint
      ) => Promise<void>;
    }) => Promise<unknown>;
    onCuratedCheckpoint?: (data: {
      databaseUrl: string;
      state: BeamProductState;
      checkpoint: BeamCuratedIntakeCheckpoint;
    }) => Promise<void>;
  };
}

export class BeamMemoryAnswerFallbackError extends Error {
  readonly diagnostics: MemoryAnswerWorkerResponse;
  readonly tokenUsage: MemoryAnswerWorkerResponse["localMemoryWorker"]["tokenUsage"];

  constructor(result: MemoryAnswerWorkerResponse) {
    // A pending reference row retains the cause, not the private worker response.
    const worker = result.localMemoryWorker;
    const cause = new Error(
      JSON.stringify({
        failureKind: worker.failureKind ?? "unknown",
        citationFailure: worker.evidenceValidationDiagnostic?.reason,
        attempts: worker.appServerExecutions?.length,
        searches: worker.searchCount,
        expansions: worker.expandCount,
        candidates: worker.candidateCount,
        promptTokens: worker.promptTokenEstimate,
        evidenceTokens: worker.evidenceTokenEstimate
      })
    );
    super("BEAM Memory Answer used a fallback instead of the real worker", {
      cause
    });
    if (!result.localMemoryWorker.usedFallback)
      throw new TypeError(
        "BeamMemoryAnswerFallbackError requires a fallback response"
      );
    this.name = "BeamMemoryAnswerFallbackError";
    this.diagnostics = result;
    this.tokenUsage = result.localMemoryWorker.tokenUsage;
  }
}

/** Secret credentials: persist outside Git with mode 0600 alongside the dump. */
export type BeamProductState = z.infer<typeof beamProductStateSchema>;

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export const referenceSourceSha256 = (source: BeamSourceSessions): string =>
  hash(JSON.stringify(source));

/** Preserve source labels verbatim; capture time is only a synthetic ordering clock. */
export const sourceSessionConversationItems = (
  source: BeamSourceSessions,
  sessionPosition: number,
  sessionId: string,
  projectId: string
) => {
  const session = source.sessions[sessionPosition];
  if (!session) throw new Error("Unknown benchmark session position");
  const offset = source.sessions
    .slice(0, sessionPosition)
    .reduce(
      (count, previous) =>
        count +
        previous.messages.length +
        (previous.messages.at(-1)?.role === "assistant" ? 1 : 0),
      0
    );
  return beamConversationItems(session.messages, sessionId, projectId).map(
    (item, turnPosition) => {
      const message = session.messages[turnPosition];
      const eventTime = new Date(
        Date.UTC(2026, 0, 1) + (offset + turnPosition) * 1000
      ).toISOString();
      const payload: Record<string, string> = message
        ? {
            type: item.sourceEventType,
            message: [
              "[Benchmark source context; date labels are verbatim, not capture timestamps]",
              ...(session.dateLabel === undefined
                ? []
                : [`Source date: ${session.dateLabel}`]),
              ...(message.speakerId === undefined
                ? []
                : [`Source speaker: ${message.speakerId}`]),
              "[Source message]",
              message.content
            ].join("\n")
          }
        : {
            type: "task_complete",
            turn_id: `reference-final-turn-${sessionPosition}`
          };
      const rawJson = { timestamp: eventTime, type: "event_msg", payload };
      return {
        ...item,
        eventTime,
        rawJson,
        sourceHash: hash(JSON.stringify(rawJson)),
        idempotencyKey: `reference:${source.benchmarkId}:session:${sessionPosition}:turn:${turnPosition}`,
        metadata: {
          projectId,
          transcriptType: item.sourceEventType,
          benchmark: source.benchmarkId,
          benchmarkTransformation: source.transformation,
          sourceSessionPosition: sessionPosition,
          sourceSessionId: session.id,
          ...(session.dateLabel === undefined
            ? {}
            : { originalDateLabel: session.dateLabel }),
          ...(message
            ? {
                sourceMessageId: message.id,
                ...(message.speakerId === undefined
                  ? {}
                  : { sourceSpeakerId: message.speakerId })
              }
            : { syntheticControl: true }),
          syntheticTimestamp: true
        }
      };
    }
  );
};

export const createBeamRecallClient = (
  environment: NodeJS.ProcessEnv,
  apiUrl: string,
  apiToken: string
): MemoryApiClient =>
  new MemoryApiClient({ ...defaultConfig(environment), apiUrl, apiToken });

export const validateBeamDatabaseAddress = (value: string): URL => {
  const connection = new URL(value);
  if (!["postgres:", "postgresql:"].includes(connection.protocol))
    throw new Error("BEAM PostgreSQL requires a PostgreSQL connection URL");
  const address = new URL(connection);
  address.username = "";
  address.password = "";
  assertLoopbackUrl(address.toString(), "BEAM PostgreSQL");
  return connection;
};

/** A benchmark transformation, not a claim that BEAM was captured by Codex. */
export const beamConversationItems = (
  history: BeamHistoryMessage[],
  sessionId: string,
  projectId: string
) => {
  const items = history.map((message, index) => {
    const eventTime = new Date(
      Date.UTC(2026, 0, 1) + index * 1000
    ).toISOString();
    const eventType =
      message.role === "user" ? "user_message" : "agent_message";
    const rawJson = {
      timestamp: eventTime,
      type: "event_msg",
      payload: { type: eventType, message: message.content }
    };
    return {
      sessionId,
      sourceKind: "codex",
      sourceAdapterVersion: "codex-transcript-v1",
      sourceTransport: "transcript",
      sourceRecordType: "event_msg",
      sourceEventType: eventType,
      sourceSequence: index,
      eventTime,
      rawJson,
      sourceHash: hash(JSON.stringify(rawJson)),
      idempotencyKey: `beam:${index}:${hash(message.id)}`,
      metadata: {
        projectId,
        transcriptType: eventType,
        beamMessageId: message.id,
        benchmarkTransformation: "beam-role-text-to-codex-event-msg-v1",
        syntheticTimestamp: true
      }
    };
  });
  if (history.at(-1)?.role !== "assistant") return items;
  const eventTime = new Date(
    Date.UTC(2026, 0, 1) + history.length * 1000
  ).toISOString();
  const rawJson = {
    timestamp: eventTime,
    type: "event_msg",
    payload: { type: "task_complete", turn_id: "beam-synthetic-final-turn" }
  };
  return [
    ...items,
    {
      sessionId,
      sourceKind: "codex",
      sourceAdapterVersion: "codex-transcript-v1",
      sourceTransport: "transcript",
      sourceRecordType: "event_msg",
      sourceEventType: "task_complete",
      sourceSequence: history.length,
      eventTime,
      rawJson,
      sourceHash: hash(JSON.stringify(rawJson)),
      idempotencyKey: `beam:synthetic-final-control:${history.length}`,
      metadata: {
        projectId,
        transcriptType: "task_complete",
        benchmarkTransformation: "beam-role-text-to-codex-event-msg-v1",
        syntheticTimestamp: true,
        syntheticControl: true
      }
    }
  ];
};

export const prepareBeamProduct = async (options: BeamProductOptions) => {
  if (options.runtimeDependencies?.allowAttributedAgentNotes)
    throw new Error(
      "Attributed Agent notes are not supported by the current product write policy"
    );
  const environment = options.environment;
  const adminUrl = environment.DATABASE_URL;
  if (!adminUrl) throw new Error("BEAM product requires DATABASE_URL");
  validateBeamDatabaseAddress(adminUrl);
  const embeddingUrl = environment.EMBEDDING_SERVICE_URL;
  const embeddingToken = environment.EMBEDDING_SERVICE_TOKEN;
  const artifactHash = environment.KOED_EMBEDDING_MODEL_SHA256;
  if (!embeddingUrl || !embeddingToken || !artifactHash)
    throw new Error("BEAM product requires a real recorded Embedding Service");
  assertLoopbackUrl(embeddingUrl, "BEAM Embedding Service");
  const model = resolveSupportedEmbeddingModelConfig(
    environment.EMBEDDING_MODEL ?? "qwen3-0.6b"
  );
  const source = options.sourceSessions;
  if (
    source &&
    (!/^[a-z0-9][a-z0-9_-]*$/u.test(source.benchmarkId) ||
      !source.transformation ||
      !source.sessions.length ||
      source.sessions.some((session) => !session.messages.length))
  )
    throw new Error("Invalid benchmark source sessions");
  const history = source
    ? source.sessions.flatMap((session) => session.messages)
    : options.history;
  if (!history.length) throw new Error("BEAM history must not be empty");
  const historySha256 = source
    ? referenceSourceSha256(source)
    : hash(JSON.stringify(options.history));
  if (options.restore) beamProductStateSchema.parse(options.restore.state);
  if (
    options.restore &&
    (options.restore.state.version !== 1 ||
      options.restore.state.historySha256 !== historySha256 ||
      options.restore.state.preparation.embeddingArtifactHash !==
        artifactHash ||
      options.restore.state.preparation.embeddingModel !== model.key)
  )
    throw new Error(
      "BEAM restored state does not match history or Embedding Service"
    );
  const envelopeEncryptionProvider =
    createEnvelopeEncryptionProviderFromEnvironment({
      environment,
      required: true
    });
  if (options.restore && source)
    validateSourceSessionMappings(options.restore.state.preparation, source);
  const databaseName = `koed_beam_${randomBytes(12).toString("hex")}`;
  const admin = createDbPool({ connectionString: adminUrl });
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }
  const databaseUrl = new URL(adminUrl);
  databaseUrl.pathname = `/${databaseName}`;
  const pool = createDbPool({ connectionString: databaseUrl.toString() });
  let api: ProductApiHandle | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await api?.close();
    } finally {
      await pool.end();
    }
    // The caller owns durable dump and explicitly scoped database cleanup.
  };
  try {
    if (options.restore)
      await options.restore.restoreDatabase(databaseUrl.toString());
    else await runDbMigrations(pool);
    const repository = createMemorySourceRepository(pool, {
      envelopeEncryptionProvider
    });
    const user = options.restore
      ? { id: options.restore.state.userId }
      : await repository.createUser({
          email: `${databaseName}@beam.koed.local`,
          displayName: "BEAM benchmark User"
        });
    const token =
      options.restore?.state.apiToken ??
      `cmt_${randomBytes(32).toString("base64url")}`;
    const pepper =
      options.restore?.state.pepper ??
      environment.API_TOKEN_PEPPER ??
      randomBytes(32).toString("hex");
    if (!options.restore)
      await repository.createApiToken({
        ownerUserId: user.id,
        name: "beam-benchmark",
        tokenHash: hash(`${pepper}${token}`),
        tokenPrefix: token.slice(0, 12),
        scopes: [],
        audit: { actorUserId: user.id, actorType: "user" }
      });
    api = await startProductApiProcess({
      environment: {
        ...environment,
        DATABASE_URL: databaseUrl.toString(),
        API_TOKEN_PEPPER: pepper
      },
      requestTimeoutMs: 900_000,
      maxResponseBytes: 32 * 1024 * 1024
    });
    const requestAsOwner: BeamOwnerRequest = async (method, path, body) =>
      (await api!.request({
        method,
        path,
        headers: { authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body })
      })) as Record<string, unknown>;
    const request = (path: string, body: ProductApiJson) =>
      requestAsOwner("POST", path, body);
    const projectId =
      options.restore?.state.projectId ?? `eval://beam/${databaseName}`;
    const productState = (
      preparation: Record<string, unknown>
    ): BeamProductState => ({
      version: 1,
      userId: user.id,
      apiToken: token,
      pepper,
      projectId,
      historySha256,
      preparation
    });
    const performIntake = async (
      sessions: BeamCuratedSourceSession[],
      preparation: Record<string, unknown>,
      checkpoint?: BeamCuratedIntakeCheckpoint
    ) =>
      options.runtimeDependencies?.runCuratedIntake?.({
        sessions,
        request: requestAsOwner,
        checkpoint,
        saveCheckpoint: options.runtimeDependencies.onCuratedCheckpoint
          ? (completed) =>
              options.runtimeDependencies!.onCuratedCheckpoint!({
                databaseUrl: databaseUrl.toString(),
                state: productState(preparation),
                checkpoint: completed
              })
          : undefined
      });
    const embedMissing = async (budget: number, curatedOnly = false) => {
      const workflow = createEmbeddingWorkflow({
        env: {
          embeddingServiceUrl: embeddingUrl,
          embeddingServiceToken: embeddingToken,
          embeddingDimensions: model.dimensions,
          embeddingVersion: model.key,
          embeddingModelArtifactHash: artifactHash,
          embeddingTokenizer: model.tokenizer,
          embeddingInputTransform: model.inputTransform,
          embeddingPooling: model.pooling,
          embeddingNormalization: model.normalization,
          embeddingBatchLimit: 16,
          embeddingMaxTextChars: 32_000,
          embeddingMaxRequestChars: 128_000,
          embeddingRequestTimeoutMs: 900_000
        } as Parameters<typeof createEmbeddingWorkflow>[0]["env"],
        repository: () => repository
      });
      let embedded = 0;
      for (;;) {
        const sources = await repository.listSourcesNeedingEmbeddings(16);
        if (!sources.length) return embedded;
        if (
          curatedOnly &&
          sources.some(({ sourceType }) => sourceType !== "curated_memory")
        )
          throw new Error(
            "Prepared transcript/LCM snapshot has pending embeddings"
          );
        await workflow.embedSources(
          sources.map(({ sourceType, sourceId }) => ({ sourceType, sourceId }))
        );
        embedded += sources.length;
        if (embedded > budget)
          throw new Error("BEAM embedding workflow failed to converge");
      }
    };
    let preparation: Record<string, unknown>;
    if (options.restore) {
      preparation = {
        ...options.restore.state.preparation,
        restoredFromDump: true,
        databaseName
      };
      if (options.restore.enrichWithCuratedMemory) {
        const runIntake = options.runtimeDependencies?.runCuratedIntake;
        if (!source || !runIntake || preparation.curated)
          throw new Error(
            "Only a source-verified transcript snapshot can be enriched"
          );
        const sessionIds = z
          .array(z.object({ sessionId: z.uuid() }))
          .parse(preparation.sourceSessionMappings);
        const curatedSessions: BeamCuratedSourceSession[] = [];
        const evidenceEvents = options.runtimeDependencies
          ?.allowAttributedAgentNotes
          ? ["user_message", "agent_message"]
          : ["user_message"];
        for (const [position, session] of source.sessions.entries()) {
          const sessionId = sessionIds[position]!.sessionId;
          const captured = await pool.query<{
            id: string;
            sequence: number;
            source_hash: string;
          }>(
            `select id::text, source_sequence::int as sequence, source_hash
             from conversation_items
             where owner_user_id = $1 and session_id = $2
               and visibility = 'personal' and personal_deleted_at is null
               and memory_excluded_at is null
               and source_event_type = any($3::text[])`,
            [user.id, sessionId, evidenceEvents]
          );
          const capturedBySequence = new Map(
            captured.rows.map((item) => [item.sequence, item])
          );
          if (capturedBySequence.size !== captured.rows.length)
            throw new Error(
              "Prepared conversation has ambiguous source positions"
            );
          const expected = sourceSessionConversationItems(
            source,
            position,
            sessionId,
            projectId
          );
          curatedSessions.push({
            id: session.id,
            dateLabel: session.dateLabel,
            turns: session.messages.map((turn, index) => {
              if (
                turn.role === "assistant" &&
                !options.runtimeDependencies?.allowAttributedAgentNotes
              )
                return turn;
              const item = capturedBySequence.get(index);
              if (!item || item.source_hash !== expected[index]?.sourceHash)
                throw new Error(
                  "Prepared source identity does not match the frozen history"
                );
              return turn.role === "assistant"
                ? { ...turn, agentEvidenceId: item.id }
                : { ...turn, userEvidenceId: item.id };
            })
          });
        }
        if (
          !options.restore.curatedCheckpoint &&
          (await repository.listSourcesNeedingEmbeddings(1)).length !== 0
        )
          throw new Error("Prepared transcript/LCM snapshot is not indexed");
        preparation.curated = await performIntake(
          curatedSessions,
          preparation,
          options.restore.curatedCheckpoint
        );
        preparation.newCuratedEmbeddings = await embedMissing(
          history.length * 100 + 1000,
          true
        );
      }
    } else {
      const sourceSessionMappings: {
        position: number;
        sourceSessionId: string;
        sessionId: string;
        sourceMessageCount: number;
        sourceItemCount: number;
        projectedEventIds: string[];
      }[] = [];
      const eventIds: string[] = [];
      const curatedSessions: BeamCuratedSourceSession[] = [];
      let projectedRawItems = 0;
      let sourceItemCount = 0;
      for (
        let position = 0;
        position < (source?.sessions.length ?? 1);
        position++
      ) {
        const sourceSession = source?.sessions[position];
        const created = await request("/v1/sessions", {
          externalSessionId: source
            ? `${databaseName}:${position}`
            : databaseName,
          sourceRuntime: "codex",
          captureMethod: "api",
          projectId,
          metadata: source
            ? {
                benchmark: source.benchmarkId,
                syntheticImport: true,
                benchmarkTransformation: source.transformation,
                sourceSessionPosition: position,
                sourceSessionId: sourceSession!.id,
                ...(sourceSession!.dateLabel === undefined
                  ? {}
                  : { originalDateLabel: sourceSession!.dateLabel })
              }
            : { benchmark: "beam", syntheticImport: true }
        });
        const sessionId = (created.session as { id?: unknown })?.id;
        if (typeof sessionId !== "string")
          throw new Error("BEAM session creation failed");
        const items = source
          ? sourceSessionConversationItems(
              source,
              position,
              sessionId,
              projectId
            )
          : beamConversationItems(options.history, sessionId, projectId);
        sourceItemCount += items.length;
        const capturedIds = new Map<number, string>();
        for (let offset = 0; offset < items.length; offset += 100) {
          const result = await request("/v1/memory/conversation-items", {
            items: items.slice(offset, offset + 100)
          });
          if (options.runtimeDependencies?.runCuratedIntake) {
            const captured = z
              .object({
                items: z.array(
                  z.object({
                    id: z.uuid(),
                    sessionId: z.uuid(),
                    sourceSequence: z.number().int().nonnegative()
                  })
                )
              })
              .parse(result);
            for (const item of captured.items) {
              if (
                item.sessionId !== sessionId ||
                capturedIds.has(item.sourceSequence)
              )
                throw new Error(
                  "Could not uniquely bind Curated Memory source turn"
                );
              capturedIds.set(item.sourceSequence, item.id);
            }
          }
        }
        if (options.runtimeDependencies?.runCuratedIntake) {
          const messages = sourceSession?.messages ?? history;
          curatedSessions.push({
            id: sourceSession?.id ?? "history",
            dateLabel: sourceSession?.dateLabel,
            turns: messages.map((message, index) => {
              if (
                message.role === "assistant" &&
                !options.runtimeDependencies?.allowAttributedAgentNotes
              )
                return message;
              const evidenceId = capturedIds.get(index);
              if (!evidenceId)
                throw new Error(
                  "Curated Memory source evidence was not captured"
                );
              return message.role === "assistant"
                ? { ...message, agentEvidenceId: evidenceId }
                : { ...message, userEvidenceId: evidenceId };
            })
          });
        }
        const sessionEventIds: string[] = [];
        let sessionProjectedRawItems = 0;
        for (;;) {
          const result = await request(
            "/v1/memory/conversation-items/project",
            {
              limit: 1000
            }
          );
          const projection = result.projection as {
            memoryEventIds?: unknown;
            rawItemsProjected?: number;
          };
          const ids = projection?.memoryEventIds;
          if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
            throw new Error("BEAM Projection returned no event attestation");
          eventIds.push(...(ids as string[]));
          sessionEventIds.push(...(ids as string[]));
          projectedRawItems += projection.rawItemsProjected ?? 0;
          sessionProjectedRawItems += projection.rawItemsProjected ?? 0;
          if (!projection.rawItemsProjected) break;
        }
        if (
          sessionProjectedRawItems !== items.length ||
          !sessionEventIds.length
        )
          throw new Error(
            `BEAM Projection processed ${projectedRawItems} of ${items.length} source items`
          );
        if (sourceSession)
          sourceSessionMappings.push({
            position,
            sourceSessionId: sourceSession.id,
            sessionId,
            sourceMessageCount: sourceSession.messages.length,
            sourceItemCount: items.length,
            projectedEventIds: sessionEventIds
          });
      }
      const lcm = options.runtimeDependencies?.runLcmJobs
        ? await options.runtimeDependencies.runLcmJobs({
            repository,
            actor: { userId: user.id },
            scheduledEventIds: eventIds
          })
        : null;
      const embeddedSources = await embedMissing(sourceItemCount * 100 + 1000);
      preparation = {
        pipeline: "real-koed-api-projection-embedding-memory-answer",
        transformation:
          source?.transformation ?? "beam-role-text-to-codex-event-msg-v1",
        ...(source
          ? {
              benchmark: source.benchmarkId,
              sourceSessionCount: source.sessions.length,
              sourceSessionMappings
            }
          : {}),
        syntheticImport: true,
        syntheticTimestamps: true,
        syntheticControlCount: sourceItemCount - history.length,
        sourceMessageCount: history.length,
        sourceItemCount,
        projectedEventIds: eventIds,
        projectedRawItems,
        projectedMessages: history.length,
        embeddedSources,
        embeddingModel: model.key,
        embeddingArtifactHash: artifactHash,
        lcmMode: lcm === null ? "raw-events-only" : "real-local-lcm",
        lcm,
        databaseName,
        databaseRetainedOnClose: true
      };
      if (options.runtimeDependencies?.runCuratedIntake) {
        preparation.curated = await performIntake(curatedSessions, preparation);
        preparation.newCuratedEmbeddings = await embedMissing(
          history.length * 100 + 1000,
          true
        );
      }
    }
    const state = productState(preparation);
    const client = createBeamRecallClient(environment, api.url, token);
    return {
      databaseUrl: databaseUrl.toString(),
      databaseName,
      pool,
      state,
      preparation,
      async retrieveSourceSessions(
        query: string,
        retrievalOptions: { candidateLimit?: number } = {}
      ) {
        if (closed) throw new Error("BEAM product is closed");
        return retrieveProductSourceSessions(
          client,
          preparation,
          query,
          retrievalOptions
        );
      },
      async answer(
        question: string,
        answerOptions?: {
          restrictClient: (
            client: MemoryAnswerRetrievalClient,
            request: BeamOwnerRequest
          ) => MemoryAnswerRetrievalClient;
        }
      ) {
        if (closed) throw new Error("BEAM product is closed");
        const result = await answerWithMemoryWorker(
          {
            markdown: "",
            evidenceBundle: {
              query: question,
              instructions:
                "Use Koed memory RAG tools to gather and judge evidence before answering.",
              evidence: [],
              retrieval: { mode: "app_server_dynamic_tools" }
            }
          },
          {
            client:
              answerOptions?.restrictClient(client, requestAsOwner) ?? client,
            config: resolveMemoryAnswerWorkerConfig(environment),
            retrievalScope: "personal",
            searchDomain: "global",
            projectId,
            responseDetail: "internal",
            captureProcessMetrics: true
          }
        );
        await options.runtimeDependencies?.onMemoryAnswer?.(result);
        if (result.localMemoryWorker.usedFallback)
          throw new BeamMemoryAnswerFallbackError(result);
        return presentBenchmarkMemoryAnswer(result);
      },
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
};

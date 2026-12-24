import { referenceError } from "../reference-memory/native-task.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MemoryApiClient,
  type MemoryAnswerWorkerResponse
} from "@koed-labs/mcp-server";
import {
  BeamMemoryAnswerFallbackError,
  beamConversationItems,
  createBeamRecallClient,
  prepareBeamProduct,
  validateBeamDatabaseAddress
} from "./product.js";
import { retrieveProductSourceSessions } from "../reference-memory/retrieval-product.js";

describe("BEAM production Recall client", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("retrieves original sessions through one bounded production raw-stage API request", async () => {
    const citation = {
      nodeId: "embedding-chunk-id",
      sourceType: "memory_event",
      sourceId: "projected-event-id",
      sourceChunkIndex: 0,
      sourceChunkCount: 1,
      retrievalStage: "raw_fallback_search",
      visibility: "personal"
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        hits: [
          {
            ...citation,
            citation,
            summaryText: "Original returned source",
            score: 0.8
          }
        ],
        retrieval: {
          retrievalMode: "semantic_vector",
          semanticRetrievalComplete: true,
          embeddingModel: "qwen3-0.6b",
          embeddingDimensions: 1024,
          stages: [{ name: "raw_fallback_search", ran: true, selectedCount: 1 }]
        }
      })
    );
    vi.stubGlobal("fetch", fetch);
    const result = await retrieveProductSourceSessions(
      createBeamRecallClient({}, "http://127.0.0.1:4321", "beam-token"),
      {
        projectedEventIds: ["projected-event-id"],
        sourceSessionMappings: [
          {
            position: 0,
            sourceSessionId: "original-session",
            sessionId: "local-session",
            projectedEventIds: ["projected-event-id"]
          }
        ]
      },
      "the original query",
      { candidateLimit: 20 }
    );
    expect(result).toMatchObject({
      status: "available",
      sourceSessionIds: ["original-session"]
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "http://127.0.0.1:4321/v1/memory/search",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          query: "the original query",
          retrieval_scope: "personal",
          search_domain: "global",
          retrieval_stage: "raw_fallback_search",
          limit: 20
        })
      })
    );
  });

  it("issues the production search contract with all caller boundaries and configured defaults", async () => {
    const payload = {
      hits: [{ nodeId: "node" }],
      retrieval: { mode: "semantic" }
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json(payload));
    vi.stubGlobal("fetch", fetch);
    const client = createBeamRecallClient(
      { MEMORY_API_REQUEST_TIMEOUT_MS: "12345" },
      "http://127.0.0.1:4321",
      "beam-token"
    );
    expect(client).toBeInstanceOf(MemoryApiClient);
    expect(client.config.requestTimeoutMs).toBe(12345);
    const query = {
      query: "my release plan",
      retrieval_scope: "personal",
      search_domain: "global",
      session_id: "session",
      project_id: "project",
      recent_days: 7,
      source_after: "2026-01-01",
      source_before: "2026-02-01",
      authorization_boundary: "owner"
    };
    await expect(client.search(query)).resolves.toEqual(payload);
    expect(fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:4321/v1/memory/search",
      expect.objectContaining({
        method: "POST",
        headers: {
          authorization: "Bearer beam-token",
          "content-type": "application/json"
        },
        body: JSON.stringify(query)
      })
    );
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("forwards expansion identity, temporal, domain and authorization parameters through the production client", async () => {
    const payload = { nodeId: "node/one", sourceItems: [] };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json(payload));
    vi.stubGlobal("fetch", fetch);
    const client = createBeamRecallClient(
      {},
      "http://127.0.0.1:4321",
      "beam-token"
    );
    expect(client.config.requestTimeoutMs).toBe(60_000);
    await expect(
      client.expand("node/one", {
        searchDomain: "project",
        sessionId: "session",
        projectId: "project",
        teamWorkspaceId: "team",
        recentDays: 3,
        sourceAfter: "2026-01-01",
        sourceBefore: "2026-02-01",
        authorizationBoundary: "owner"
      })
    ).resolves.toEqual(payload);
    expect(fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:4321/v1/memory/nodes/node%2Fone/expand?search_domain=project&session_id=session&project_id=project&team_workspace_id=team&recent_days=3&source_after=2026-01-01&source_before=2026-02-01&authorization_boundary=owner",
      expect.objectContaining({
        method: "GET",
        headers: { authorization: "Bearer beam-token" }
      })
    );
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("BEAM Memory Answer fallback diagnostics", () => {
  const response = (usedFallback: boolean): MemoryAnswerWorkerResponse => ({
    markdown: "Raw fallback text",
    retrieval: { evidenceCount: 0 },
    localMemoryWorker: {
      provider: "codex",
      promptVersion: "test",
      jobId: "job",
      model: "luna",
      usedFallback,
      tokenUsage: {
        total: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 }
      },
      appServerExecutions: [{ model: "luna", status: "failed" }]
    }
  });

  it("retains the entire worker response and native usage without mutation", () => {
    const result = response(true);
    const original = structuredClone(result);
    const error = new BeamMemoryAnswerFallbackError(result);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("BeamMemoryAnswerFallbackError");
    expect(error.diagnostics).toBe(result);
    expect(error.tokenUsage).toBe(result.localMemoryWorker.tokenUsage);
    expect(error.diagnostics).toEqual(original);
    expect(error.diagnostics.localMemoryWorker.appServerExecutions).toEqual(
      original.localMemoryWorker.appServerExecutions
    );
  });

  it("keeps fallback counts and classification in a pending reference row", () => {
    const result = response(true);
    result.localMemoryWorker.failureKind = "resource_limit";
    result.localMemoryWorker.searchCount = 4;
    result.localMemoryWorker.errorMessage = "private prompt echo";
    const pending = referenceError(new BeamMemoryAnswerFallbackError(result));
    expect(JSON.parse(pending.cause!)).toEqual({
      failureKind: "resource_limit",
      searches: 4,
      attempts: 1
    });
  });

  it("only represents worker responses that actually used fallback", () => {
    expect(() => new BeamMemoryAnswerFallbackError(response(false))).toThrow(
      /requires a fallback response/
    );
  });
});

describe("BEAM product import", () => {
  it("accepts authenticated loopback PostgreSQL addresses with intact connection credentials", () => {
    const connection = validateBeamDatabaseAddress(
      "postgres://koed_eval:password@127.0.0.1:55432/koed_eval_fixture"
    );
    expect(connection.hostname).toBe("127.0.0.1");
    expect(connection.username).toBe("koed_eval");
    expect(connection.password).toBe("password");
    expect(connection.port).toBe("55432");
    expect(connection.pathname).toBe("/koed_eval_fixture");
    expect(() =>
      validateBeamDatabaseAddress(
        "postgres://koed_eval:password@database.example.com:55432/koed_eval_fixture"
      )
    ).toThrow(/loopback/);
  });

  it("preserves source text and role while explicitly labeling the benchmark envelope", () => {
    const history = [
      { id: "m1", role: "user" as const, content: "First\nmessage" },
      {
        id: "m2",
        role: "assistant" as const,
        content: "A reply with all its content."
      }
    ];
    const items = beamConversationItems(history, "session", "project");
    expect(
      items.slice(0, history.length).map((item) => item.rawJson.payload)
    ).toEqual([
      { type: "user_message", message: history[0]!.content },
      { type: "agent_message", message: history[1]!.content }
    ]);
    expect(items.map((item) => item.sourceSequence)).toEqual([0, 1, 2]);
    expect(items[1]!.metadata).toMatchObject({
      beamMessageId: "m2",
      benchmarkTransformation: "beam-role-text-to-codex-event-msg-v1",
      syntheticTimestamp: true
    });
    expect(beamConversationItems(history, "session", "project")).toEqual(items);
    expect(items[0]!.idempotencyKey).not.toEqual(items[1]!.idempotencyKey);
    expect(items[2]).toMatchObject({
      sourceAdapterVersion: "codex-transcript-v1",
      sourceRecordType: "event_msg",
      sourceEventType: "task_complete",
      rawJson: {
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "beam-synthetic-final-turn" }
      },
      metadata: { syntheticControl: true }
    });
  });

  it("uses one terminal control for final assistant output, retaining every content message", () => {
    const history = Array.from({ length: 188 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 ? ("assistant" as const) : ("user" as const),
      content: `Original ${index}`
    }));
    const items = beamConversationItems(history, "session", "project");
    expect(items).toHaveLength(189);
    expect(
      items.filter((item) => item.sourceEventType === "task_complete")
    ).toHaveLength(1);
    expect(items.slice(0, 188).map((item) => item.rawJson.payload)).toEqual(
      history.map((message) => ({
        type: message.role === "user" ? "user_message" : "agent_message",
        message: message.content
      }))
    );
    expect(
      beamConversationItems(history.slice(0, -1), "session", "project")
    ).toHaveLength(187);
  });

  it("rejects non-loopback databases before allocating state", async () => {
    await expect(
      prepareBeamProduct({
        directory: "/tmp/beam",
        environment: {
          DATABASE_URL: "postgresql://user:pass@example.com/production"
        },
        history: [{ id: "1", role: "user", content: "hello" }]
      })
    ).rejects.toThrow(/loopback/i);
  });

  it("requires real Embedding Service provenance before allocating state", async () => {
    await expect(
      prepareBeamProduct({
        directory: "/tmp/beam",
        environment: { DATABASE_URL: "postgresql://localhost/beam" },
        history: [{ id: "1", role: "user", content: "hello" }]
      })
    ).rejects.toThrow(/real recorded Embedding Service/);
  });

  it("rejects a restored dump for different history before allocating state", async () => {
    let restored = false;
    await expect(
      prepareBeamProduct({
        directory: "/tmp/beam",
        environment: {
          DATABASE_URL: "postgresql://localhost/beam",
          EMBEDDING_SERVICE_URL: "http://localhost:8765",
          EMBEDDING_SERVICE_TOKEN: "test",
          KOED_EMBEDDING_MODEL_SHA256: "artifact"
        },
        history: [{ id: "1", role: "user", content: "changed history" }],
        restore: {
          state: {
            version: 1,
            userId: "user",
            apiToken: "token",
            pepper: "pepper",
            projectId: "project",
            historySha256: "0".repeat(64),
            preparation: {
              embeddingArtifactHash: "artifact",
              embeddingModel: "qwen3-0.6b"
            }
          },
          async restoreDatabase() {
            restored = true;
          }
        }
      })
    ).rejects.toThrow(/does not match history/);
    expect(restored).toBe(false);
  });
});

import { createServer, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDbPool,
  createMemorySourceRepository,
  type EmbeddableSourceRecord
} from "@koed-labs/db";
import { resolveSupportedEmbeddingModelConfig } from "@koed-labs/shared";
import type { EmbeddedChunk } from "@koed-labs/worker/embedding-workflow";
import { retrievalSuccessCases, type RetrievalSuccessCase } from "./cases.js";
import {
  idealRetrievalSuccessRun,
  retrievalStagesUsed,
  runDeterministicRetrievalSuccessBenchmark,
  scoreRetrievalSuccessRun,
  type RetrievalSuccessRunInput
} from "./benchmark.js";
import {
  createServiceEmbeddingProvider,
  createEmbeddingProvider,
  databaseUrlWithName,
  deterministicEmbeddingVector,
  embedPendingSources,
  maintenanceDatabaseUrl,
  withTemporaryEmbeddingEnv
} from "./live-runner.js";

const caseById = new Map(retrievalSuccessCases.map((item) => [item.id, item]));

const mustCase = (id: string): RetrievalSuccessCase => {
  const benchmarkCase = caseById.get(id);
  if (!benchmarkCase) {
    throw new Error(`Missing benchmark case ${id}`);
  }
  return benchmarkCase;
};

const readRequestBody = async (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });

afterEach(() => vi.unstubAllGlobals());
const embeddingModel = resolveSupportedEmbeddingModelConfig("qwen3-0.6b");
const serviceHealth = {
  status: "ok",
  modelKey: embeddingModel.key,
  dimensions: embeddingModel.dimensions,
  artifactHash: embeddingModel.defaultArtifactSha256,
  batchLimit: 2,
  maxTextChars: 200_000,
  maxRequestChars: 1_000_000
};
const embeddingSources: EmbeddableSourceRecord[] = ["alpha", "beta"].map(
  (name, index) => ({
    sourceType: "memory_event",
    sourceId: `source-${index + 1}`,
    ownerUserId: "user-1",
    visibility: "personal",
    text: `${name} benchmark source`,
    sourceHash: `hash-${index + 1}`
  })
);
const chunkedServiceResponse = (texts: string[]) => {
  const chunks: EmbeddedChunk[] = texts.flatMap((text, inputIndex) => {
    const middle = Math.floor(text.length / 2);
    return [text.slice(0, middle), text.slice(middle)].map(
      (part, chunkIndex) => ({
        inputIndex,
        chunkIndex,
        chunkCount: 2,
        tokenCount: chunkIndex + 3,
        text: part,
        vector: Array.from({ length: 1024 }, (_, dimension) =>
          dimension === inputIndex * 2 + chunkIndex ? 1 : 0
        )
      })
    );
  });
  return {
    model: embeddingModel.key,
    dimensions: 1024,
    measuredTokens: null,
    vectors: chunks.map((chunk) => chunk.vector),
    chunks
  };
};
const embeddingRepositoryFixture = (sources = embeddingSources) => {
  const pool = createDbPool({
    connectionString: "postgresql://fixture@127.0.0.1:1/koed_eval_no_connection"
  });
  vi.spyOn(pool, "connect").mockImplementation(() => {
    throw new Error("Fixture must not open a database connection");
  });
  const repository = createMemorySourceRepository(pool);
  const list = vi
    .spyOn(repository, "listSourcesNeedingEmbeddings")
    .mockResolvedValueOnce(sources)
    .mockResolvedValue([]);
  vi.spyOn(repository, "getEmbeddableSource").mockImplementation(
    async (type, id) =>
      sources.find(
        (source) => source.sourceType === type && source.sourceId === id
      ) ?? null
  );
  const current = vi
    .spyOn(repository, "getCurrentSourceEmbeddingChunkCount")
    .mockResolvedValue(null);
  vi.spyOn(repository, "getPersonalSourceReplicationPolicy").mockResolvedValue(
    null
  );
  vi.spyOn(repository, "getEmbeddingWorkFence").mockImplementation(
    async (source) => `fixture:${source.sourceId}`
  );
  const replace = vi
    .spyOn(repository, "replaceSourceEmbeddings")
    .mockImplementation(async (input) => ({
      ids: input.chunks.map((_, index) => `${input.source.sourceId}:${index}`),
      inserted: true
    }));
  return { repository, list, current, replace, close: () => pool.end() };
};

describe("retrieval-success benchmark cases", () => {
  it("covers the retrieval behaviours KOE-167 is meant to protect", () => {
    expect(retrievalSuccessCases).toHaveLength(7);
    expect(
      retrievalSuccessCases.every(
        (benchmarkCase) =>
          benchmarkCase.runs === 5 &&
          benchmarkCase.boundaryProfile === "post-koe-166-defaults"
      )
    ).toBe(true);

    expect(
      retrievalSuccessCases.some(
        (benchmarkCase) => benchmarkCase.expected.temporal?.recentDays === 30
      )
    ).toBe(true);
    expect(
      retrievalSuccessCases.every(
        (benchmarkCase) =>
          benchmarkCase.expected.requiredEvidenceIds !== undefined ||
          benchmarkCase.expected.forbiddenEvidenceIds !== undefined
      )
    ).toBe(true);
  });
});

describe("retrieval-success benchmark scoring", () => {
  it("scores deterministic ideal runs at full marks", () => {
    const summary = runDeterministicRetrievalSuccessBenchmark();

    expect(summary.runs).toHaveLength(
      retrievalSuccessCases.reduce(
        (count, benchmarkCase) => count + benchmarkCase.runs,
        0
      )
    );
    expect(summary.totalScore).toBe(summary.maxScore);
    expect(summary.averageScoreRatio).toBe(1);
    expect(summary.answerCorrectRate).toBe(1);
    expect(summary.evidenceRelevantRate).toBe(1);
    expect(summary.irrelevantEvidenceLeakRate).toBe(0);
  });

  it("penalizes irrelevant evidence leaks from noisy tool output", () => {
    const benchmarkCase = mustCase("fresh-tail-story-detail");
    const score = scoreRetrievalSuccessRun(benchmarkCase, {
      caseId: benchmarkCase.id,
      runIndex: 0,
      answer: {
        memoryStatus: "found",
        answerMarkdown: "The keeper was Tamar."
      },
      evidence: [
        {
          sourceId: "fresh-story-lamp-keeper",
          retrievalStage: "fresh_pending_search"
        },
        {
          sourceId: "fresh-story-tool-echo",
          retrievalStage: "raw_fallback_search"
        }
      ],
      searches: [
        { retrievalStage: "score_scan" },
        { retrievalStage: "fresh_pending_search" }
      ]
    });

    expect(score.irrelevantEvidenceLeaked).toBe(true);
    expect(
      score.details.find(
        (detail) => detail.name === "evidence_forbidden:fresh-story-tool-echo"
      )
    ).toMatchObject({ score: 0, reason: "irrelevant evidence leaked" });
  });

  it("penalizes noisy echo evidence regardless of the internal route", () => {
    const benchmarkCase = mustCase(
      "semantic-question-avoid-lexical-repeated-terms"
    );
    const score = scoreRetrievalSuccessRun(benchmarkCase, {
      caseId: benchmarkCase.id,
      runIndex: 0,
      answer: {
        memoryStatus: "found",
        answerMarkdown: "The apprentice was Celandine."
      },
      evidence: [
        {
          sourceId: "event-recipe-apprentice",
          retrievalStage: "fresh_pending_search"
        },
        {
          sourceId: "event-recipe-echo",
          retrievalStage: "lexical_search"
        }
      ],
      searches: [
        { retrievalStage: "score_scan" },
        { retrievalStage: "lexical_search" }
      ]
    });

    expect(score.lexicalUsed).toBe(true);
    expect(
      score.details.find(
        (detail) => detail.name === "evidence_forbidden:event-recipe-echo"
      )
    ).toMatchObject({ score: 0, reason: "irrelevant evidence leaked" });
  });

  it("rewards a grounded exact-filename answer without prescribing a route", () => {
    const benchmarkCase = mustCase("lexical-exact-filename");
    const score = scoreRetrievalSuccessRun(
      benchmarkCase,
      idealRetrievalSuccessRun(benchmarkCase)
    );

    expect(score.lexicalUsed).toBe(true);
    expect(score.score).toBe(score.maxScore);
  });

  it("extracts retrieval stages from nested retrieval metadata", () => {
    const run: RetrievalSuccessRunInput = {
      caseId: "nested",
      runIndex: 0,
      answer: {
        memoryStatus: "found",
        answerMarkdown: ""
      },
      evidence: [],
      retrievals: [
        {
          stages: [
            { name: "rollup_search", selectedCount: 1 },
            {
              retrievals: [
                { retrieval_stage: "scoped_leaf_search", used: true },
                { stage: "raw_fallback_search", selected_count: 1 }
              ]
            }
          ]
        }
      ]
    };

    expect(retrievalStagesUsed(run)).toEqual([
      "rollup_search",
      "scoped_leaf_search",
      "raw_fallback_search"
    ]);
  });

  it("does not count retrieval stages that ran but selected no evidence", () => {
    const benchmarkCase = mustCase("rollup-to-scoped-leaf-decision-v2");
    const score = scoreRetrievalSuccessRun(benchmarkCase, {
      caseId: benchmarkCase.id,
      runIndex: 0,
      answer: {
        memoryStatus: "found",
        answerMarkdown: "We chose token limits to reduce noisy giant chunks."
      },
      evidence: [
        {
          sourceId: "turn-boundary-project-rollup",
          retrievalStage: "rollup_search"
        }
      ],
      searches: [
        { retrievalStage: "score_scan" },
        { retrievalStage: "scoped_leaf_search" }
      ],
      retrievals: [
        {
          stages: [
            { name: "score_scan", ran: true, used: false, selectedCount: 0 },
            { name: "rollup_search", ran: true, used: true, selectedCount: 1 },
            {
              name: "scoped_leaf_search",
              ran: true,
              used: false,
              selectedCount: 0
            }
          ]
        }
      ]
    });

    expect(score.retrievalStagesUsed).toEqual(["score_scan", "rollup_search"]);
    expect(
      score.details.some((detail) => detail.name.startsWith("stage_"))
    ).toBe(false);
  });
});

describe("retrieval-success live benchmark helpers", () => {
  it("uses deterministic normalized embeddings for temporary DB runs", () => {
    const first = deterministicEmbeddingVector("Aston Villa memory answer");
    const second = deterministicEmbeddingVector("Aston Villa memory answer");
    const norm = Math.sqrt(
      first.reduce((sum, value) => sum + value * value, 0)
    );

    expect(first).toHaveLength(1024);
    expect(first).toEqual(second);
    expect(norm).toBeCloseTo(1, 8);
  });

  it("preserves required Postgres URL query parameters for temporary DB URLs", () => {
    const baseUrl =
      "postgres://koed:secret@example.test:5432/koed?sslmode=require&connect_timeout=10";

    expect(databaseUrlWithName(baseUrl, "koed_eval")).toBe(
      "postgres://koed:secret@example.test:5432/koed_eval?sslmode=require&connect_timeout=10"
    );
    expect(maintenanceDatabaseUrl(baseUrl)).toBe(
      "postgres://koed:secret@example.test:5432/postgres?sslmode=require&connect_timeout=10"
    );
  });

  it("isolates embedding settings while running against the deterministic server", async () => {
    const previous = {
      EMBEDDING_SERVICE_URL: process.env.EMBEDDING_SERVICE_URL,
      EMBEDDING_SERVICE_TOKEN: process.env.EMBEDDING_SERVICE_TOKEN,
      EMBEDDING_MODEL: process.env.EMBEDDING_MODEL,
      EMBEDDING_QUERY_INSTRUCTION_ENABLED:
        process.env.EMBEDDING_QUERY_INSTRUCTION_ENABLED
    };
    process.env.EMBEDDING_SERVICE_URL = "http://original.test";
    process.env.EMBEDDING_SERVICE_TOKEN = "original-token";
    process.env.EMBEDDING_MODEL = "original-model";
    delete process.env.EMBEDDING_QUERY_INSTRUCTION_ENABLED;

    try {
      await withTemporaryEmbeddingEnv(
        "http://deterministic.test",
        "koed-retrieval-success-eval",
        "qwen3-0.6b",
        "disabled",
        async () => {
          expect(process.env.EMBEDDING_SERVICE_URL).toBe(
            "http://deterministic.test"
          );
          expect(process.env.EMBEDDING_SERVICE_TOKEN).toBe(
            "koed-retrieval-success-eval"
          );
          expect(process.env.EMBEDDING_MODEL).toBe("qwen3-0.6b");
          expect(process.env.EMBEDDING_QUERY_INSTRUCTION_ENABLED).toBe("false");
        }
      );

      expect(process.env.EMBEDDING_SERVICE_URL).toBe("http://original.test");
      expect(process.env.EMBEDDING_SERVICE_TOKEN).toBe("original-token");
      expect(process.env.EMBEDDING_MODEL).toBe("original-model");
      expect(process.env.EMBEDDING_QUERY_INSTRUCTION_ENABLED).toBeUndefined();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it("stores every service chunk with its source association and production embedding metadata", async () => {
    const embedRequests: { token: string | undefined; texts: string[] }[] = [];
    const server = createServer((request, response) => {
      void (async () => {
        if (request.method === "GET" && request.url === "/health") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(serviceHealth));
          return;
        }
        if (request.method === "POST" && request.url === "/embed") {
          const body = JSON.parse(await readRequestBody(request)) as {
            texts?: string[];
          };
          const texts = body.texts ?? [];
          embedRequests.push({
            token: request.headers["x-koed-embedding-token"]?.toString(),
            texts
          });
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(chunkedServiceResponse(texts)));
          return;
        }
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: "not found" }));
      })().catch((error: unknown) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            detail: error instanceof Error ? error.message : "test error"
          })
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected local test server address");
    }

    const fixture = embeddingRepositoryFixture();
    try {
      const provider = await createServiceEmbeddingProvider({
        embeddingServiceUrl: `http://127.0.0.1:${address.port}`,
        embeddingServiceToken: "test-token"
      });
      await embedPendingSources(fixture.repository, provider);

      expect(embedRequests).toEqual([
        {
          token: "test-token",
          texts: ["alpha benchmark source", "beta benchmark source"]
        }
      ]);
      expect(fixture.list).toHaveBeenCalledWith(serviceHealth.batchLimit);
      const response = chunkedServiceResponse(
        embeddingSources.map((source) => source.text)
      );
      expect(fixture.replace).toHaveBeenCalledTimes(2);
      for (const [index, source] of embeddingSources.entries()) {
        expect(fixture.replace).toHaveBeenCalledWith({
          source,
          workFence: `fixture:${source.sourceId}`,
          model: embeddingModel.key,
          modelArtifactHash: embeddingModel.defaultArtifactSha256,
          dimensions: 1024,
          version: embeddingModel.key,
          tokenizer: embeddingModel.tokenizer,
          inputTransform: embeddingModel.inputTransform,
          pooling: embeddingModel.pooling,
          normalization: embeddingModel.normalization,
          chunks: response.chunks
            .filter((chunk) => chunk.inputIndex === index)
            .map((chunk) => ({
              vector: chunk.vector,
              chunkIndex: chunk.chunkIndex,
              chunkCount: chunk.chunkCount,
              inputTokenCount: chunk.tokenCount,
              sourceText: chunk.text
            }))
        });
      }
    } finally {
      await fixture.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it.each(["vector-count", "input-index"] as const)(
    "rejects malformed service %s before storing source embeddings",
    async (invalid) => {
      const response = chunkedServiceResponse(
        embeddingSources.map((source) => source.text)
      );
      if (invalid === "vector-count")
        response.vectors.push(response.vectors[0]!);
      else response.chunks[0]!.inputIndex = embeddingSources.length;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) =>
          Response.json(
            String(input).endsWith("/health") ? serviceHealth : response
          )
        )
      );
      const fixture = embeddingRepositoryFixture();
      try {
        const provider = await createServiceEmbeddingProvider({
          embeddingServiceUrl: "http://fixture.invalid",
          embeddingServiceToken: "fixture-token"
        });
        await expect(
          embedPendingSources(fixture.repository, provider)
        ).rejects.toThrow(
          "embedding service returned an invalid 1024-dim response"
        );
        expect(fixture.replace).not.toHaveBeenCalled();
      } finally {
        await fixture.close();
      }
    }
  );

  it("rejects inconsistent service-advertised source request limits", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ...serviceHealth,
          maxRequestChars: serviceHealth.maxTextChars - 1
        })
      )
    );
    await expect(
      createServiceEmbeddingProvider({
        embeddingServiceUrl: "http://fixture.invalid",
        embeddingServiceToken: "fixture-token"
      })
    ).rejects.toThrow("invalid source request limits");
  });

  it("preserves explicit deterministic diagnostic source embeddings", async () => {
    const fixture = embeddingRepositoryFixture();
    const upsert = vi
      .spyOn(fixture.repository, "upsertSourceEmbedding")
      .mockImplementation(async (input) => ({
        id: input.source.sourceId,
        inserted: true
      }));
    const provider = await createEmbeddingProvider({
      embeddingProvider: "deterministic"
    });
    try {
      await embedPendingSources(fixture.repository, provider);
      expect(provider.provider).toBe("deterministic-local-http");
      expect(upsert).toHaveBeenCalledTimes(embeddingSources.length);
      for (const source of embeddingSources)
        expect(upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            source,
            model: embeddingModel.key,
            dimensions: 1024,
            vector: deterministicEmbeddingVector(source.text)
          })
        );
    } finally {
      await provider.close();
      await fixture.close();
    }
  });
});

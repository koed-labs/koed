import { describe, expect, it, vi } from "vitest";
import {
  retrieveProductSourceSessions,
  validateSourceSessionMappings
} from "./retrieval-product.js";

const preparation = () => ({
  projectedEventIds: ["event-a", "event-b"],
  sourceSessionMappings: [
    {
      position: 0,
      sourceSessionId: "original-a",
      sessionId: "local-a",
      projectedEventIds: ["event-a"]
    },
    {
      position: 1,
      sourceSessionId: "original-b",
      sessionId: "local-b",
      projectedEventIds: ["event-b"]
    }
  ]
});
const hit = (
  sourceId: string,
  sourceChunkIndex = 0,
  summaryText = "Raw source"
) => {
  const citation = {
    nodeId: `${sourceId}-chunk-${sourceChunkIndex}`,
    sourceType: "memory_event",
    sourceId,
    sourceChunkIndex,
    sourceChunkCount: 2,
    retrievalStage: "raw_fallback_search",
    visibility: "personal"
  };
  return { ...citation, citation, summaryText, score: 0.8 };
};
const response = (
  hits = [hit("event-b"), hit("event-a"), hit("event-b", 1)]
) => ({
  hits,
  retrieval: {
    retrievalMode: "semantic_vector",
    semanticRetrievalComplete: true,
    embeddingModel: "real-model",
    embeddingDimensions: 1024,
    stages: [
      {
        name: "raw_fallback_search",
        ran: true,
        selectedCount: hits.length,
        maxAllowed: 50,
        scoreThreshold: 0
      }
    ]
  }
});

describe("bounded production source-session retrieval", () => {
  it("uses the existing personal/global source stage verbatim and preserves ranked chunks and native bytes", async () => {
    const payload = response([
      hit("event-b", 1, "\u00e9"),
      hit("event-a"),
      hit("event-b")
    ]);
    const client = { search: vi.fn().mockResolvedValue(payload) };
    const query = `  ${"query ".repeat(6000)}  `;
    const result = await retrieveProductSourceSessions(
      client,
      preparation(),
      query,
      { candidateLimit: 4 }
    );
    expect(client.search).toHaveBeenCalledExactlyOnceWith({
      query,
      retrieval_scope: "personal",
      search_domain: "global",
      retrieval_stage: "raw_fallback_search",
      limit: 4
    });
    expect(result.status).toBe("available");
    expect(result.sourceSessionIds).toEqual(["original-b", "original-a"]);
    expect(result.hits.map(({ rank, hit: raw }) => [rank, raw])).toEqual(
      payload.hits.map((raw, index) => [index + 1, raw])
    );
    expect(result.hits[0]?.textBytes).toBe(2);
    expect(result.returnedTextBytes).toBe(
      payload.hits.reduce(
        (total, raw) => total + Buffer.byteLength(raw.summaryText),
        0
      )
    );
    expect(result.metadata).toMatchObject({
      selectedStage: "raw_fallback_search",
      candidateLimit: 4,
      queryCharacterLimit: null,
      queryLimitStatus: "unknown",
      retrieval: payload.retrieval
    });
  });

  it("recognizes an attested complete empty stage as available", async () => {
    const result = await retrieveProductSourceSessions(
      { search: vi.fn().mockResolvedValue(response([])) },
      preparation(),
      "missing"
    );
    expect(result).toMatchObject({
      status: "available",
      sourceSessionIds: [],
      hits: [],
      returnedTextBytes: 0
    });
  });

  it.each([
    { retrieval: {} },
    {
      retrieval: {
        ...response().retrieval,
        retrievalMode: "embedding_unavailable"
      }
    },
    {
      retrieval: { ...response().retrieval, semanticRetrievalComplete: false }
    },
    {
      retrieval: {
        ...response().retrieval,
        semanticRetrievalError: "embedding failed"
      }
    },
    { retrieval: { ...response().retrieval, embeddingModel: null } },
    { retrieval: { ...response().retrieval, stages: [] } },
    {
      retrieval: {
        ...response().retrieval,
        stages: [{ name: "raw_fallback_search", ran: false }]
      }
    },
    {
      retrieval: {
        ...response().retrieval,
        stages: [{ name: "raw_fallback_search", ran: true, selectedCount: 0 }]
      }
    },
    { hits: [hit("unmapped-event")] },
    {
      hits: [
        {
          ...hit("event-a"),
          sourceType: "memory_node",
          parentNodeIds: ["event-a", "event-b"]
        }
      ]
    },
    {
      hits: [
        {
          ...hit("event-a"),
          citation: { ...hit("event-a").citation, sourceId: "event-b" }
        }
      ]
    },
    { hits: [{ ...hit("event-a"), sourceChunkIndex: -1 }] }
  ])(
    "fails closed for degraded, unsupported or unverifiable API results: %j",
    async (override) => {
      const result = await retrieveProductSourceSessions(
        { search: vi.fn().mockResolvedValue({ ...response(), ...override }) },
        preparation(),
        "question"
      );
      expect(result).toMatchObject({
        status: "unavailable",
        sourceSessionIds: [],
        hits: []
      });
      expect(result.reason).toBeTruthy();
    }
  );

  it("surfaces API rejection, including query limits, without retry or truncation", async () => {
    const search = vi
      .fn()
      .mockRejectedValue(new Error("query exceeds embedding input limit"));
    const result = await retrieveProductSourceSessions(
      { search },
      preparation(),
      "entire query"
    );
    expect(result).toMatchObject({
      status: "unavailable",
      reason: "query exceeds embedding input limit"
    });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("bounds candidates before making requests", async () => {
    const search = vi.fn();
    await expect(
      retrieveProductSourceSessions({ search }, preparation(), "query", {
        candidateLimit: 51
      })
    ).rejects.toThrow(/1 to 50/);
    const payload = response();
    search.mockResolvedValue(payload);
    expect(
      await retrieveProductSourceSessions({ search }, preparation(), "query", {
        candidateLimit: 2
      })
    ).toMatchObject({ status: "unavailable", sourceSessionIds: [] });
  });
});

describe("durable source-session mappings", () => {
  it("restores repeated original IDs by position and deduplicates retrieval at their first ranked hit", async () => {
    const data = preparation();
    data.sourceSessionMappings[1]!.sourceSessionId = "original-a";
    expect(
      validateSourceSessionMappings(data, {
        sessions: [{ id: "original-a" }, { id: "original-a" }]
      })
    ).toEqual(data.sourceSessionMappings);
    const result = await retrieveProductSourceSessions(
      { search: vi.fn().mockResolvedValue(response()) },
      data,
      "query"
    );
    expect(result).toMatchObject({
      status: "available",
      sourceSessionIds: ["original-a"],
      metadata: { aggregation: "first-ranked-chunk-per-original-session" }
    });
    expect(
      result.hits.map(({ rank, sourceSessionId, hit: raw }) => [
        rank,
        sourceSessionId,
        raw.sourceId
      ])
    ).toEqual([
      [1, "original-a", "event-b"],
      [2, "original-a", "event-a"],
      [3, "original-a", "event-b"]
    ]);
  });

  it("still rejects repeated Koed session identities even when original IDs repeat", () => {
    const data = preparation();
    data.sourceSessionMappings[1]!.sourceSessionId = "original-a";
    data.sourceSessionMappings[1]!.sessionId = "local-a";
    expect(() => validateSourceSessionMappings(data)).toThrow(/mapping/);
  });

  it("validates original order and event coverage for restored state", () => {
    expect(
      validateSourceSessionMappings(preparation(), {
        sessions: [{ id: "original-a" }, { id: "original-b" }]
      })
    ).toHaveLength(2);
    expect(() =>
      validateSourceSessionMappings(preparation(), {
        sessions: [{ id: "original-b" }, { id: "original-a" }]
      })
    ).toThrow(/mapping/);
  });

  it("rejects missing, incomplete and ambiguous provenance before retrieval", async () => {
    for (const data of [
      {},
      { ...preparation(), projectedEventIds: ["event-a"] },
      {
        ...preparation(),
        sourceSessionMappings: preparation().sourceSessionMappings.map(
          (mapping) => ({ ...mapping, projectedEventIds: ["event-a"] })
        )
      }
    ]) {
      const search = vi.fn();
      expect(
        await retrieveProductSourceSessions({ search }, data, "query")
      ).toMatchObject({ status: "unavailable", sourceSessionIds: [] });
      expect(search).not.toHaveBeenCalled();
    }
  });
});

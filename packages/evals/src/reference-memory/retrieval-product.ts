import type { MemoryApiClient } from "@koed-labs/mcp-server";

const selectedStage = "raw_fallback_search";

export interface SourceSessionMapping {
  position: number;
  sourceSessionId: string;
  sessionId: string;
  projectedEventIds: string[];
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validate persisted provenance, including restored dumps, without inferring ancestry. */
export const validateSourceSessionMappings = (
  preparation: Record<string, unknown>,
  source?: { sessions: { id: string }[] }
): SourceSessionMapping[] => {
  const mappings = preparation.sourceSessionMappings;
  if (!Array.isArray(mappings) || !mappings.length)
    throw new Error("Source session mappings are unavailable");
  const sessionIds = new Set<string>();
  const eventIds = new Set<string>();
  for (const [position, mapping] of mappings.entries()) {
    if (
      !record(mapping) ||
      mapping.position !== position ||
      typeof mapping.sourceSessionId !== "string" ||
      !mapping.sourceSessionId ||
      typeof mapping.sessionId !== "string" ||
      !mapping.sessionId ||
      !Array.isArray(mapping.projectedEventIds) ||
      !mapping.projectedEventIds.length ||
      sessionIds.has(mapping.sessionId) ||
      (source && source.sessions[position]?.id !== mapping.sourceSessionId)
    )
      throw new Error("Invalid source session mapping");
    sessionIds.add(mapping.sessionId);
    for (const eventId of mapping.projectedEventIds) {
      if (typeof eventId !== "string" || !eventId || eventIds.has(eventId))
        throw new Error("Invalid or ambiguous projected event mapping");
      eventIds.add(eventId);
    }
  }
  if (source && source.sessions.length !== mappings.length)
    throw new Error("Source session mapping count does not match source");
  const projected = preparation.projectedEventIds;
  if (
    !Array.isArray(projected) ||
    projected.length !== eventIds.size ||
    new Set(projected).size !== eventIds.size ||
    projected.some((id) => typeof id !== "string" || !eventIds.has(id))
  )
    throw new Error("Source session mappings do not match projected events");
  return mappings as SourceSessionMapping[];
};

export interface SourceSessionRetrievalHit {
  rank: number;
  sourceSessionId: string;
  textBytes: number;
  hit: Record<string, unknown>;
}

export interface SourceSessionRetrievalResult {
  status: "available" | "unavailable";
  sourceSessionIds: string[];
  hits: SourceSessionRetrievalHit[];
  returnedTextBytes: number;
  metadata: {
    selectedStage: "raw_fallback_search";
    candidateLimit: number;
    apiCandidateLimit: 50;
    queryCharacterLimit: null;
    queryLimitStatus: "unknown";
    aggregation: "first-ranked-chunk-per-original-session";
    candidateWindow: "single-api-response";
    cutoff: "production-api-score-threshold-and-candidate-limit";
    retrieval?: Record<string, unknown>;
  };
  reason?: string;
}

/** One bounded production API call; no model, expansion, reranking, or gold data. */
export const retrieveProductSourceSessions = async (
  client: Pick<MemoryApiClient, "search">,
  preparation: Record<string, unknown>,
  query: string,
  options: { candidateLimit?: number } = {}
): Promise<SourceSessionRetrievalResult> => {
  const candidateLimit = options.candidateLimit ?? 50;
  if (
    !Number.isInteger(candidateLimit) ||
    candidateLimit < 1 ||
    candidateLimit > 50
  )
    throw new Error(
      "Source retrieval candidateLimit must be an integer from 1 to 50"
    );
  const metadata: SourceSessionRetrievalResult["metadata"] = {
    selectedStage,
    candidateLimit,
    apiCandidateLimit: 50,
    queryCharacterLimit: null,
    queryLimitStatus: "unknown",
    aggregation: "first-ranked-chunk-per-original-session",
    candidateWindow: "single-api-response",
    cutoff: "production-api-score-threshold-and-candidate-limit"
  };
  const unavailable = (reason: string): SourceSessionRetrievalResult => ({
    status: "unavailable",
    sourceSessionIds: [],
    hits: [],
    returnedTextBytes: 0,
    metadata,
    reason
  });
  if (!query.trim()) return unavailable("Query must not be empty");
  try {
    const mappings = validateSourceSessionMappings(preparation);
    const eventSessions = new Map(
      mappings.flatMap((mapping) =>
        mapping.projectedEventIds.map(
          (id) => [id, mapping.sourceSessionId] as const
        )
      )
    );
    const response: unknown = await client.search({
      query,
      retrieval_scope: "personal",
      search_domain: "global",
      retrieval_stage: selectedStage,
      limit: candidateLimit
    });
    if (!record(response) || !record(response.retrieval))
      return unavailable("Missing production retrieval diagnostics");
    const retrieval = response.retrieval;
    metadata.retrieval = retrieval;
    if (
      retrieval.retrievalMode !== "semantic_vector" ||
      retrieval.semanticRetrievalComplete !== true ||
      retrieval.semanticRetrievalError ||
      typeof retrieval.embeddingModel !== "string" ||
      !retrieval.embeddingModel ||
      !Number.isInteger(retrieval.embeddingDimensions) ||
      Number(retrieval.embeddingDimensions) < 1
    )
      return unavailable("Semantic retrieval was unavailable or incomplete");
    const stages = retrieval.stages;
    if (
      !Array.isArray(stages) ||
      stages.length !== 1 ||
      !record(stages[0]) ||
      stages[0].name !== selectedStage ||
      stages[0].ran !== true ||
      stages[0].error
    )
      return unavailable("Requested raw source stage was not attested");
    if (!Array.isArray(response.hits) || response.hits.length > candidateLimit)
      return unavailable("Invalid bounded source hit response");
    const hits: SourceSessionRetrievalHit[] = [];
    const sourceSessionIds: string[] = [];
    const seenSessions = new Set<string>();
    for (const [index, hit] of response.hits.entries()) {
      if (
        !record(hit) ||
        hit.sourceType !== "memory_event" ||
        typeof hit.sourceId !== "string" ||
        typeof hit.nodeId !== "string" ||
        !hit.nodeId ||
        hit.retrievalStage !== selectedStage ||
        hit.visibility !== "personal" ||
        typeof hit.summaryText !== "string" ||
        typeof hit.score !== "number" ||
        !Number.isFinite(hit.score) ||
        !record(hit.citation) ||
        hit.citation.sourceType !== hit.sourceType ||
        hit.citation.sourceId !== hit.sourceId ||
        hit.citation.nodeId !== hit.nodeId ||
        hit.citation.retrievalStage !== selectedStage ||
        hit.citation.visibility !== "personal" ||
        !Number.isInteger(hit.sourceChunkIndex) ||
        Number(hit.sourceChunkIndex) < 0 ||
        !Number.isInteger(hit.sourceChunkCount) ||
        Number(hit.sourceChunkCount) <= Number(hit.sourceChunkIndex) ||
        hit.citation.sourceChunkIndex !== hit.sourceChunkIndex ||
        hit.citation.sourceChunkCount !== hit.sourceChunkCount
      )
        return unavailable(
          "Hit is not a verified ranked raw Memory Event chunk"
        );
      const sourceSessionId = eventSessions.get(hit.sourceId);
      if (!sourceSessionId)
        return unavailable(
          "Raw Memory Event has no durable source session mapping"
        );
      hits.push({
        rank: index + 1,
        sourceSessionId,
        textBytes: Buffer.byteLength(hit.summaryText, "utf8"),
        hit
      });
      if (!seenSessions.has(sourceSessionId)) {
        seenSessions.add(sourceSessionId);
        sourceSessionIds.push(sourceSessionId);
      }
    }
    if (stages[0].selectedCount !== hits.length)
      return unavailable("Raw source stage selected count does not match hits");
    return {
      status: "available",
      sourceSessionIds,
      hits,
      returnedTextBytes: hits.reduce((total, hit) => total + hit.textBytes, 0),
      metadata
    };
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
};

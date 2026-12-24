import {
  structuredLcmSummarySchema,
  validateLcmLexicalAnchors
} from "@koed-labs/core";
import {
  verifyRecommendationProjection as verifyProjection,
  currentRecommendationLeafLineage,
  embeddingTextHash,
  lcmSummaryEmbeddingSourceHash,
  lcmSummaryEmbeddingText,
  type RecommendationStorageContract,
  type RecommendationStorageSnapshot
} from "@koed-labs/db";
import {
  groupBy,
  type Access,
  type EmbeddingContract,
  type PromptObservation,
  type RecommendationSample,
  type SourceEvent,
  type SummaryNode
} from "./input.js";

type EventRow = RecommendationStorageSnapshot["events"][number];
type NodeRow = RecommendationStorageSnapshot["nodes"][number];
type StoredChunk = RecommendationStorageSnapshot["promptEmbeddings"][number];

const maxSourceCharacters = 64_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function allCurrentVectors(
  rows: StoredChunk[],
  expectedHash: string,
  text: string,
  dimensions: number,
  wholeTurn: boolean
) {
  const input = text.trim();
  if (!input || input.length > maxSourceCharacters) return undefined;
  const contentHash = embeddingTextHash(text);
  const current = rows
    .filter(
      (row) =>
        row.source_hash === expectedHash && row.content_hash === contentHash
    )
    .sort((left, right) => left.chunk_index - right.chunk_index);
  if (!current.length || (wholeTurn && current.length !== 1)) return undefined;
  // Chunks can overlap or have transport separators trimmed. Check ordered
  // coverage of the actual input and reject gaps containing non-whitespace.
  let coveredEnd = 0;
  let previousStart = -1;
  const verified = [];
  for (const [index, row] of current.entries()) {
    const chunk = row.input_text;
    const vector = row.vector;
    if (
      row.chunk_index !== index ||
      row.chunk_count !== current.length ||
      typeof chunk !== "string" ||
      !chunk.trim() ||
      row.input_hash !== embeddingTextHash(chunk) ||
      !Array.isArray(vector) ||
      vector.length !== dimensions ||
      !vector.every(
        (value) => typeof value === "number" && Number.isFinite(value)
      ) ||
      !vector.some((value) => value !== 0)
    )
      return undefined;
    const firstUncovered =
      coveredEnd + (input.slice(coveredEnd).match(/^\s*/)?.[0].length ?? 0);
    const firstPossibleStart = Math.max(
      previousStart + 1,
      coveredEnd - chunk.length + 1,
      0
    );
    const start = input.indexOf(chunk, firstPossibleStart);
    if (start < 0 || start > firstUncovered) return undefined;
    previousStart = start;
    coveredEnd = start + chunk.length;
    verified.push({ values: vector as number[], tokens: row.input_tokens });
  }
  return input.slice(coveredEnd).trim() ? undefined : verified;
}

function verifyLeaf(
  node: NodeRow,
  links: RecommendationStorageSnapshot["nodeLinks"],
  events: Map<
    string,
    { row: EventRow; proof: NonNullable<ReturnType<typeof verifyProjection>> }
  >
) {
  const lineage = currentRecommendationLeafLineage(
    node,
    links,
    (id) => events.get(id)?.row
  );
  if (
    !node.revision ||
    !lineage ||
    !Array.isArray(node.source_items_json) ||
    node.source_items_json.length !== lineage.sources.length
  )
    return undefined;

  const sourceIds: string[] = [];
  const grounding: string[] = [];
  for (const [index, source] of lineage.sources.entries()) {
    const saved = record(node.source_items_json[index]);
    const proof = events.get(source.id)!.proof;
    if (
      !saved ||
      saved.kind !== "memory_event" ||
      saved.sourceTable !== "memory_events" ||
      saved.visibility !== "personal" ||
      saved.sourceId !== source.id ||
      saved.position !== index ||
      saved.text !== proof.lcmText ||
      (saved.actor !== source.payload.actor &&
        !(saved.actor === "assistant" && source.payload.actor === "agent")) ||
      saved.occurredAt !== source.occurred_at.toISOString()
    )
      return undefined;
    sourceIds.push(source.id);
    grounding.push(proof.lcmTextForEvidence);
  }
  if (lineage.context)
    grounding.push(events.get(lineage.context.id)!.proof.lcmTextForEvidence);

  const parsed = structuredLcmSummarySchema.safeParse(
    node.summary_structured_json
  );
  if (
    !parsed.success ||
    !parsed.data.lexical_anchors.length ||
    parsed.data.summary_text !== node.summary_text.trim() ||
    validateLcmLexicalAnchors(parsed.data.lexical_anchors, grounding).rejected
      .length
  )
    return undefined;
  const displayed =
    node.body_text?.trim() && node.body_text.trim() !== node.summary_text.trim()
      ? `${node.summary_text} ${node.body_text}`.trim()
      : node.summary_text.trim();
  return {
    summary: parsed.data,
    sourceIds,
    hash: lcmSummaryEmbeddingSourceHash(
      node.source_hash,
      node.id,
      node.revision
    ),
    embeddingText: lcmSummaryEmbeddingText(displayed, parsed.data, {
      pending: false
    })
  };
}

export interface SnapshotScope {
  ownerUserId: string;
  projectIds: readonly string[];
  from: string;
  until: string;
}

export function adaptStorageSnapshot(
  snapshot: RecommendationStorageSnapshot,
  scope: SnapshotScope,
  contract: RecommendationStorageContract
) {
  const access: Access = {
    scopeId: scope.ownerUserId,
    personal: true,
    permitted: true,
    captureAllowed: true,
    retained: true,
    deleted: false
  };
  const evaluatorContract: EmbeddingContract = {
    provider: "koed-local",
    model: contract.model,
    revision: JSON.stringify([
      contract.version,
      contract.artifactHash,
      contract.tokenizer,
      contract.inputTransform,
      contract.pooling,
      contract.normalization
    ]),
    dimensions: contract.dimensions
  };
  const sessionMap = new Map(
    snapshot.sessions.map((session) => [session.id, session.logical_session_id])
  );
  if (new Set(sessionMap.values()).size !== snapshot.sessions.length)
    throw new Error("Snapshot contains ambiguous logical sessions");
  const withinWindow = (at: Date) =>
    Date.parse(scope.from) <= at.getTime() &&
    at.getTime() < Date.parse(scope.until);
  const sessions = snapshot.sessions.map((row) => ({
    id: row.logical_session_id,
    projectIds: row.project_ids,
    directProjectIds: row.direct_project_ids,
    excludedProjectIds: row.excluded_project_ids,
    startedAt: row.first_activity_at.toISOString(),
    lastActivityAt: row.last_activity_at.toISOString(),
    access
  }));
  const projectionLinks = groupBy(
    snapshot.projectionLinks,
    (link) => link.event_id
  );
  const nodeLinks = groupBy(snapshot.nodeLinks, (link) => link.node_id);
  const promptVectors = groupBy(
    snapshot.promptEmbeddings,
    (chunk) => chunk.source_id
  );
  const leafVectors = groupBy(
    snapshot.leafEmbeddings,
    (chunk) => chunk.source_id
  );
  const verifiedEvents = new Map<
    string,
    { row: EventRow; proof: NonNullable<ReturnType<typeof verifyProjection>> }
  >();
  const exclusions = {
    ...snapshot.exclusions,
    event_projection_binding: 0,
    prompt_embedding_binding: 0,
    leaf_lineage_or_anchor_binding: 0,
    leaf_embedding_binding: 0
  };
  const sources: SourceEvent[] = [];
  const prompts: PromptObservation[] = [];
  const nodes: SummaryNode[] = [];
  for (const row of snapshot.events) {
    const sessionId = sessionMap.get(row.session_id);
    const proof = verifyProjection(row, projectionLinks.get(row.id) ?? []);
    if (!sessionId || !withinWindow(row.occurred_at) || !proof) {
      exclusions.event_projection_binding++;
      continue;
    }
    verifiedEvents.set(row.id, { row, proof });
    const logicalSubmissionId = proof.logicalIdentity
      ? JSON.stringify([sessionId, proof.logicalIdentity])
      : undefined;
    sources.push({
      id: row.id,
      sessionId,
      occurredAt: row.occurred_at.toISOString(),
      access,
      kind: proof.kind,
      text: proof.lcmTextForEvidence,
      logicalSubmissionId
    });
    if (proof.kind !== "user_turn") continue;
    if (!proof.completeText) {
      prompts.push({
        sourceId: row.id,
        representation: {
          kind: "projection_chunk",
          index: proof.chunkIndex,
          count: proof.chunkCount
        }
      });
      continue;
    }
    const stored = promptVectors.get(row.id) ?? [];
    const matching =
      row.include_in_embedding &&
      row.source_hash &&
      proof.embeddingText.trim() === proof.completeText.trim()
        ? allCurrentVectors(
            stored,
            row.source_hash,
            proof.embeddingText,
            contract.dimensions,
            true
          )?.[0]
        : undefined;
    if (stored.length && !matching) exclusions.prompt_embedding_binding++;
    prompts.push({
      sourceId: row.id,
      representation: {
        kind: "complete",
        text: proof.completeText,
        wholeTurnEmbedding: matching
          ? { contract: evaluatorContract, values: matching.values }
          : undefined,
        tokenCount: matching?.tokens ?? undefined
      }
    });
  }

  for (const row of snapshot.nodes) {
    const sessionId = sessionMap.get(row.session_id);
    const proof = verifyLeaf(row, nodeLinks.get(row.id) ?? [], verifiedEvents);
    if (!sessionId || !proof) {
      exclusions.leaf_lineage_or_anchor_binding++;
      continue;
    }
    const stored = leafVectors.get(row.id) ?? [];
    const vectors = allCurrentVectors(
      stored,
      proof.hash,
      proof.embeddingText,
      contract.dimensions,
      false
    );
    if (stored.length && !vectors) exclusions.leaf_embedding_binding++;
    const occurredAt = Math.max(
      ...proof.sourceIds.map((id) =>
        verifiedEvents.get(id)!.row.occurred_at.getTime()
      )
    );
    nodes.push({
      id: row.id,
      sessionId,
      occurredAt: new Date(occurredAt).toISOString(),
      access,
      kind: "leaf",
      status: "completed",
      currentRevision: row.revision,
      summary: proof.summary,
      sourceIds: proof.sourceIds,
      embeddings: (vectors ?? []).map(({ values }) => ({
        revision: row.revision,
        embedding: { contract: evaluatorContract, values }
      }))
    });
  }
  const sample: RecommendationSample = {
    scope: {
      id: scope.ownerUserId,
      projectIds: scope.projectIds,
      from: scope.from,
      until: scope.until
    },
    contracts: { prompt: evaluatorContract, leaf: evaluatorContract },
    sessions,
    sources,
    prompts,
    nodes
  };
  return { sample, exclusions };
}

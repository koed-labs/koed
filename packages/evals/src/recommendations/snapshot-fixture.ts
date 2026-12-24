import { createHash } from "node:crypto";
import {
  lcmSummaryEmbeddingText,
  type RecommendationStorageContract,
  type RecommendationStorageSnapshot
} from "@koed-labs/db";
import { recommendationFixture } from "./fixture.js";

export const fixtureStorageContract: RecommendationStorageContract = {
  model: "fixed-vectors",
  dimensions: 5,
  version: "fixture-v1",
  artifactHash: "00".repeat(32),
  tokenizer: "fixture-tokenizer",
  inputTransform: "fixture-input",
  pooling: "fixture-pooling",
  normalization: "fixture-l2"
};

export const fixtureHash = (
  value: string,
  encoding: "hex" | "base64url" = "hex"
) => createHash("sha256").update(value, "utf8").digest(encoding);

export function rebindFixtureEmbedding(
  row: RecommendationStorageSnapshot["promptEmbeddings"][number],
  sourceHash: string,
  sourceText: string
) {
  row.source_hash = sourceHash;
  row.content_hash = fixtureHash(sourceText, "base64url");
  row.input_text = sourceText.trim();
  row.input_hash = fixtureHash(row.input_text, "base64url");
}

export function rebindFixtureEvent(
  event: RecommendationStorageSnapshot["events"][number]
) {
  const metadata = event.payload.metadata as Record<string, unknown>;
  const manifest = metadata.semanticItemManifest as { sourceHash: string }[];
  const unitType = metadata.semanticUnitType;
  event.source_hash = `projection:${unitType}:${fixtureHash(
    JSON.stringify({
      projectionVersion: metadata.projectionVersion,
      unitType,
      sourceIdentities: metadata.logicalSourceIds,
      sourceHashes: manifest.map((item) => item.sourceHash),
      content: event.payload.content,
      embeddingContent: metadata.embeddingContent,
      lcmContent: metadata.lcmContent,
      includeInEmbedding: event.include_in_embedding,
      includeInLcm: event.include_in_lcm,
      chunkIndex: metadata.sourceChunkIndex
    })
  )}`;
}

export function recommendationStorageFixture() {
  const fixture = recommendationFixture();
  const snapshot: RecommendationStorageSnapshot = {
    sessions: fixture.sessions.map((session) => ({
      id: session.id,
      logical_session_id: session.id,
      project_ids: [...session.projectIds],
      direct_project_ids: [...session.projectIds],
      excluded_project_ids: [],
      first_activity_at: new Date(session.startedAt),
      last_activity_at: new Date(session.lastActivityAt)
    })),
    events: [],
    projectionLinks: [],
    nodes: [],
    nodeLinks: [],
    promptEmbeddings: [],
    leafEmbeddings: [],
    exclusions: {
      session_capture_policy: 0,
      event_lifecycle_or_projection: 0,
      event_unreadable: 0,
      node_lifecycle_or_completion: 0,
      node_unresolved_lineage: 0,
      node_unreadable: 0,
      prompt_embedding_inactive_or_contract: 0,
      prompt_embedding_unreadable: 0,
      leaf_embedding_inactive_or_contract: 0,
      leaf_embedding_unreadable: 0
    }
  };
  for (const source of fixture.sources) {
    const sourceId = `captured-item-${source.id}`;
    const captured = new Date(source.occurredAt);
    const actor = source.kind === "user_turn" ? "user" : "assistant";
    const sourceIdentity = source.logicalSubmissionId ?? `logical-${sourceId}`;
    const sourceHash = fixtureHash(source.text);
    const event: RecommendationStorageSnapshot["events"][number] = {
      id: source.id,
      session_id: source.sessionId,
      occurred_at: captured,
      captured_at: captured,
      source_hash: null,
      include_in_embedding: true,
      include_in_lcm: true,
      payload: {
        actor,
        content: source.text,
        metadata: {
          projectionVersion: "conversation-projection-v3",
          semanticUnitType: source.kind,
          includeInEmbedding: true,
          includeInLcm: true,
          sourceChunkIndex: 0,
          sourceChunkCount: 1,
          sourceItemCount: 1,
          rawConversationItemIds: [sourceId],
          logicalSourceIds: [sourceIdentity],
          logicalSourceId: sourceIdentity,
          embeddingContent: source.text,
          lcmContent: source.text,
          semanticItemManifest: [
            {
              sourceIds: [sourceId],
              sourceHash,
              sourceIdentity,
              actor,
              kind: actor === "user" ? "user_message" : "agent_message",
              offsetStart: 0,
              offsetEnd: source.text.length,
              sourceSequence: 1,
              sourceEventTime: source.occurredAt,
              includeInEmbedding: true,
              includeInLcm: true
            }
          ]
        }
      }
    };
    rebindFixtureEvent(event);
    snapshot.events.push(event);
    snapshot.projectionLinks.push({
      event_id: source.id,
      source_id: sourceId,
      eligible: true,
      source_hash: sourceHash,
      source_identity: sourceIdentity,
      event_time: captured,
      source_sequence: "1",
      transport_chunk_count: 1
    });
    const observation = fixture.prompts.find(
      ({ sourceId }) => sourceId === source.id
    );
    if (
      observation?.representation.kind === "complete" &&
      observation.representation.wholeTurnEmbedding
    ) {
      const chunk = {
        source_id: source.id,
        source_hash: "",
        content_hash: "",
        input_hash: "",
        chunk_index: 0,
        chunk_count: 1,
        input_tokens: 10,
        input_text: "",
        vector: observation.representation.wholeTurnEmbedding.values
      };
      rebindFixtureEmbedding(chunk, event.source_hash!, source.text);
      snapshot.promptEmbeddings.push(chunk);
    }
  }
  for (const plant of fixture.nodes) {
    const summary = plant.summary!;
    const sourceHash = fixtureHash(plant.id);
    const at = new Date(plant.occurredAt);
    const items = plant.sourceIds.map((sourceId, position) => {
      const source = fixture.sources.find(({ id }) => id === sourceId)!;
      snapshot.nodeLinks.push({
        node_id: plant.id,
        event_id: sourceId,
        source_order: position,
        has_other_source: false
      });
      return {
        kind: "memory_event",
        sourceTable: "memory_events",
        sourceId,
        position,
        visibility: "personal",
        text: source.text,
        occurredAt: source.occurredAt,
        actor: source.kind === "user_turn" ? "user" : "assistant"
      };
    });
    snapshot.nodes.push({
      id: plant.id,
      session_id: plant.sessionId,
      source_span_start: at,
      source_span_end: at,
      source_event_count: plant.sourceIds.length,
      revision: plant.currentRevision,
      source_hash: sourceHash,
      source_items_json: items,
      summary_structured_json: summary,
      summary_text: summary.summary_text,
      body_text: summary.summary_text,
      context_event_id: null
    });
    const vector = plant.embeddings[0]!.embedding.values;
    const chunk = {
      source_id: plant.id,
      source_hash: "",
      content_hash: "",
      input_hash: "",
      chunk_index: 0,
      chunk_count: 1,
      input_tokens: 12,
      input_text: "",
      vector
    };
    rebindFixtureEmbedding(
      chunk,
      fixtureHash(
        `${sourceHash}:lcm-summary-embedding-anchors-v1:${plant.currentRevision}`
      ),
      lcmSummaryEmbeddingText(summary.summary_text, summary, { pending: false })
    );
    snapshot.leafEmbeddings.push(chunk);
  }
  return {
    snapshot,
    scope: {
      ownerUserId: fixture.scope.id,
      projectIds: fixture.scope.projectIds,
      from: fixture.scope.from,
      until: fixture.scope.until
    }
  };
}

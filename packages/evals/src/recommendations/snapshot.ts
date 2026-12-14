import {
  codexIdePromptUserText,
  structuredLcmSummarySchema,
  validateLcmLexicalAnchors
} from "@koed-labs/core";
import {
  conversationSemanticProjectionSourceHash,
  currentRecommendationLeafLineage,
  embeddingTextHash,
  lcmSummaryEmbeddingSourceHash,
  lcmSummaryEmbeddingText,
  type RecommendationStorageContract,
  type RecommendationStorageSnapshot
} from "@koed-labs/db";
import { classifyApprovalActivity } from "@koed-labs/shared";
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
type ProjectionLink = RecommendationStorageSnapshot["projectionLinks"][number];
type NodeRow = RecommendationStorageSnapshot["nodes"][number];
type StoredChunk = RecommendationStorageSnapshot["promptEmbeddings"][number];

const maxSourceCharacters = 64_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const approvalOrNonUserContext =
  /^\s*(?:<environment_context>|<system-reminder>|# AGENTS\.md instructions)/i;

function verifyProjection(event: EventRow, links: ProjectionLink[]) {
  const metadata = record(event.payload.metadata);
  const content = event.payload.content;
  const rawIds = metadata?.rawConversationItemIds;
  const linkedIds =
    Array.isArray(rawIds) && rawIds.length === links.length
      ? new Set(rawIds)
      : undefined;
  const actor = event.payload.actor;
  if (
    !metadata ||
    classifyApprovalActivity({ metadata }) ||
    typeof content !== "string" ||
    !content.trim() ||
    content.length > maxSourceCharacters ||
    metadata.threadKind === "subagent" ||
    metadata.includeInEmbedding !== event.include_in_embedding ||
    metadata.includeInLcm !== event.include_in_lcm ||
    !Array.isArray(metadata.semanticItemManifest) ||
    !metadata.semanticItemManifest.length ||
    linkedIds?.size !== links.length ||
    !links.every((link) => link.eligible && linkedIds.has(link.source_id))
  )
    return undefined;
  const kind = metadata.semanticUnitType;
  if (
    !(
      (kind === "user_turn" && actor === "user") ||
      (kind === "agent_turn" &&
        (actor === "agent" ||
          actor === "assistant" ||
          actor === "tool" ||
          actor === "subagent"))
    )
  )
    return undefined;
  const chunkIndex = metadata.sourceChunkIndex;
  const chunkCount = metadata.sourceChunkCount;
  if (
    typeof chunkIndex !== "number" ||
    typeof chunkCount !== "number" ||
    !Number.isSafeInteger(chunkIndex) ||
    !Number.isSafeInteger(chunkCount) ||
    chunkIndex < 0 ||
    chunkIndex >= chunkCount
  )
    return undefined;

  const linkById = new Map(links.map((link) => [link.source_id, link]));
  let offset = 0;
  const manifest: { item: Record<string, unknown>; text: string }[] = [];
  for (const raw of metadata.semanticItemManifest) {
    const item = record(raw);
    if (
      !item ||
      !Array.isArray(item.sourceIds) ||
      item.sourceIds.length !== 1 ||
      typeof item.sourceIds[0] !== "string" ||
      item.offsetStart !== offset ||
      typeof item.offsetEnd !== "number" ||
      !Number.isSafeInteger(item.offsetEnd) ||
      item.offsetEnd <= offset ||
      item.offsetEnd > content.length ||
      typeof item.sourceIdentity !== "string" ||
      !item.sourceIdentity ||
      typeof item.sourceHash !== "string" ||
      typeof item.includeInEmbedding !== "boolean" ||
      typeof item.includeInLcm !== "boolean"
    )
      return undefined;
    const link = linkById.get(item.sourceIds[0]);
    if (
      !link ||
      link.transport_chunk_count !== 1 ||
      !link.source_hash ||
      item.sourceHash !== link.source_hash ||
      item.sourceIdentity !== link.source_identity ||
      !link.event_time ||
      item.sourceEventTime !== link.event_time.toISOString() ||
      String(item.sourceSequence) !== String(link.source_sequence)
    )
      return undefined;
    const text = content.slice(offset, item.offsetEnd);
    if (
      item.offsetEnd < content.length &&
      content.slice(item.offsetEnd, item.offsetEnd + 2) !== "\n\n"
    )
      return undefined;
    manifest.push({ item, text });
    linkById.delete(link.source_id);
    offset = item.offsetEnd + 2;
  }
  if (linkById.size || offset !== content.length + 2) return undefined;
  const identities = [
    ...new Set(manifest.map(({ item }) => String(item.sourceIdentity)))
  ];
  if (
    !Array.isArray(metadata.logicalSourceIds) ||
    JSON.stringify(metadata.logicalSourceIds) !== JSON.stringify(identities) ||
    metadata.logicalSourceId !== identities[0]
  )
    return undefined;
  const purposeText = (key: "includeInEmbedding" | "includeInLcm") =>
    manifest
      .filter(({ item, text }) => item[key] && text.trim())
      .map(({ text }) => text)
      .join("\n\n");
  const embeddingText = purposeText("includeInEmbedding");
  const lcmText = purposeText("includeInLcm");
  if (
    metadata.embeddingContent !== embeddingText ||
    metadata.lcmContent !== lcmText
  )
    return undefined;
  const rebuilt = metadata.semanticBundleRebuiltFromMemoryEventId;
  if (typeof metadata.projectionVersion !== "string") return undefined;
  const sourceHash = conversationSemanticProjectionSourceHash({
    projectionVersion: metadata.projectionVersion,
    rebuiltFromMemoryEventId: typeof rebuilt === "string" ? rebuilt : undefined,
    unitType: kind,
    sourceIdentities: identities,
    sourceHashes: [
      ...new Set(manifest.map(({ item }) => String(item.sourceHash)))
    ],
    content,
    embeddingContent: embeddingText,
    lcmContent: lcmText,
    includeInEmbedding: event.include_in_embedding,
    includeInLcm: event.include_in_lcm,
    chunkIndex
  });
  if (event.source_hash !== sourceHash) return undefined;
  const first = manifest[0]!;
  const userItem =
    kind === "user_turn" &&
    first.item.actor === "user" &&
    first.item.kind === "user_message" &&
    manifest.length === 1 &&
    identities.length === 1;
  // Split offsets are local to each projected chunk. They never establish
  // completeness, even when the surviving chunk spans its entire payload.
  const whole =
    userItem &&
    chunkIndex === 0 &&
    chunkCount === 1 &&
    first.item.itemSplitCount === undefined &&
    first.item.itemSplitIndex === undefined &&
    metadata.sourceItemCount === 1 &&
    (event.include_in_embedding || event.include_in_lcm);
  const promptText = whole ? codexIdePromptUserText(content) : "";
  const lcmTextForEvidence = manifest
    .filter(
      ({ item }) =>
        item.includeInLcm &&
        ((item.actor === "user" && item.kind === "user_message") ||
          ((item.actor === "agent" || item.actor === "assistant") &&
            (item.kind === "agent_message" || item.kind === "final_message")))
    )
    .map(({ item, text }) =>
      item.actor === "user" ? codexIdePromptUserText(text) : text
    )
    .filter((text) => !approvalOrNonUserContext.test(text))
    .join("\n\n");
  return {
    kind: kind as "user_turn" | "agent_turn",
    embeddingText,
    lcmText,
    lcmTextForEvidence,
    chunkIndex,
    chunkCount,
    logicalIdentity: userItem ? String(identities[0]) : undefined,
    completeText:
      promptText.trim() && !approvalOrNonUserContext.test(promptText)
        ? promptText
        : undefined
  };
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

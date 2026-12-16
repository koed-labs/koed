import { codexIdePromptUserText } from "@koed-labs/core";
import { classifyApprovalActivity } from "@koed-labs/shared";
import { conversationSemanticProjectionSourceHash } from "./conversation-semantic-projection.js";
import type { RecommendationStorageSnapshot } from "./recommendation-snapshot-repository.js";

type EventRow = RecommendationStorageSnapshot["events"][number];
type ProjectionLink = RecommendationStorageSnapshot["projectionLinks"][number];
const maxSourceCharacters = 64_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const approvalOrNonUserContext =
  /^\s*(?:<environment_context>|<system-reminder>|# AGENTS\.md instructions)/i;

export function verifyRecommendationProjection(
  event: EventRow,
  links: ProjectionLink[]
) {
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

import {
  deviceEmbeddingContractHash,
  deviceClaimReadySql,
  nodeEmbeddingTextSql,
  ENCRYPTED_MEMORY_NODE_TEXT,
  nodeWorkRevisionSql
} from "./embedding-coverage.js";
import { embeddingWorkFence } from "./embedding-work-fence.js";
import {
  localEmbeddingMatchSql,
  matchingQueuedSourceSql,
  matchingRecallSourceSql,
  mixedLocalRecall
} from "./embedding-provenance-sql.js";
import { AI_CLIENT_CONNECTION_IDS } from "@koed-labs/shared/ai-client-connections";
import {
  encryptedConversationItemSource,
  hydrateConversationProjectionRow,
  loadLogicalConversationProjectionItem,
  type ConversationProjectionRawRow,
  type LogicalConversationProjectionItem
} from "./conversation-item-content.js";
import {
  insertHistoricalToolPairs,
  type ToolDisplayWrite
} from "./historical-tool-projection.js";
import { decryptAuthorizedEncryptedFieldPayload } from "./encrypted-payload-repository.js";
import { createRecallActivityRepository } from "./recall-activity-repository.js";
import { readConversationRecall } from "./conversation-recall-repository.js";
import {
  antigravityTurnCompletionSql,
  isAntigravityTurnCompletion
} from "./antigravity-turn-completion.js";
import { personalSharingToolMetadata } from "./personal-sharing-tool-metadata.js";
import {
  personalOwnerIdSchema,
  stripHarnessBlocks,
  stripHarnessMarkup
} from "@koed-labs/shared";
import {
  createPersonalSelectionConsumerRepository,
  createPersonalInventorySelectionRepository
} from "./personal-selection-consumer-repository.js";
import { createPersonalProjectDefaultRepository } from "./personal-project-default-repository.js";
import { createPersonalMembershipReviewRepository } from "./personal-membership-review-repository.js";
import { createPersonalConfigurationRepository } from "./personal-configuration-repository.js";
import { createPersonalSourceCorrectionRepository } from "./personal-source-correction-repository.js";
import { createPersonalFolderHintEvidenceRepository } from "./personal-folder-hint-evidence-repository.js";
import { createPersonalConversationOrganizationRepository } from "./personal-conversation-organization-repository.js";
import {
  effectiveProjectPathSql,
  effectiveProjectNameSql
} from "./project-scope-sql.js";
import {
  repositoryIdentitySchema,
  repositoryScopeId,
  planRepositorySearch
} from "@koed-labs/shared";
import {
  personalSearchCandidatesSql,
  type RetrievalStageName
} from "./personal-search-candidates-sql.js";
import {
  authorizedPersonalRawEvidence,
  personalSourceSelectionSql,
  projectPersonalSelectionQuery,
  projectPersonalInspectionQuery
} from "./personal-selection-sql.js";
import {
  authorizedPersonalDerivedEvidence,
  personalMemoryNodeSelectionSql,
  personalCuratedMemorySelectionSql,
  personalNodeLineageSql
} from "./personal-derived-selection-sql.js";
import {
  loadPersonalExpansionChildren,
  loadPersonalExpansionMessages
} from "./personal-expansion-sources.js";
import {
  canonicalGlobalCandidateKey,
  classifyRepositoryEvidence
} from "./global-repository-context.js";
import { createRepositoryReviewRepository } from "./repository-review-repository.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { cancellableRead, type DatabaseRead } from "./cancellable-read.js";
import {
  createAuditRepository,
  recordAuditEventWithClient
} from "./audit-repository.js";
import { createAuthSessionRepository } from "./auth-session-repository.js";
import {
  approvalConversationItemSql,
  semanticMemoryEventEligibleSql
} from "./approval-activity-sql.js";
import { createPersonalMembershipRepository } from "./personal-membership-repository.js";
import { createPersonalProjectExclusionRepository } from "./personal-project-exclusion-repository.js";
import { createPersonalProjectBatchRepository } from "./personal-project-batch-repository.js";
import { createPersonalProjectRuleRepository } from "./personal-project-rule-repository.js";
import { createCapturedSessionRepository } from "./captured-session-repository.js";
import {
  getFloatingKinActivity,
  readFloatingKinPreviewHeader,
  readFloatingKinProjectedPreview,
  readFloatingKinRawRows,
  readFloatingKinSealedRows
} from "./floating-kin-repository.js";
import {
  floatingKinEvidenceBudgetBytes,
  floatingKinEvidenceLimit,
  floatingKinPreviewTextLimit,
  type FloatingKinEvidence,
  type FloatingKinEvidenceRequest,
  type FloatingKinPreview
} from "@koed-labs/shared";
import { checkDatabase, createDb } from "./connection.js";
import {
  conversationSemanticChunkPolicyContent,
  conversationSemanticEventMetadata,
  conversationSemanticProjectionGroups,
  conversationSemanticUnitActor,
  conversationSemanticUnitChunks,
  conversationSemanticUnitTypeForActor,
  createProjectionTokenCounter,
  CURRENT_CONVERSATION_PROJECTION_VERSION,
  joinedSemanticContentTokenCount,
  uniqueOrderedStrings,
  type ConversationSemanticProjectionItem,
  type ConversationSemanticUnitType,
  type PendingAgentSemanticBundle,
  type SemanticBundleSealReason
} from "./conversation-semantic-projection.js";
import { createConversationItemRepository } from "./conversation-item-repository.js";
import {
  findGrokBuildSourceAdapter,
  grokBuildSourceAdapters
} from "@koed-labs/shared";
import { conversationSourceRuntime } from "./conversation-source-runtime.js";
import { createConversationSourceJournalRepository } from "./conversation-source-journal-repository.js";
import { createConversationPresentationRepository } from "./conversation-presentation-repository.js";
import {
  loadConversationPresentationPolicySnapshot,
  ownerVisibleApprovalPresentationSql,
  type ConversationPresentationPolicySnapshot
} from "./conversation-presentation-policy.js";
import {
  createHistoricalImportRepository,
  wakeHistoricalImportForSessionProgress
} from "./historical-import-repository.js";
import { embeddingTableForDimensions } from "./embedding-coverage.js";
import { createCollaborationRepository } from "./collaboration-repository.js";
import { invalidateDerivedMemoryForMemoryEvents } from "./derived-memory-invalidation.js";
import { loadLcmContextItems, type LcmContextEvent } from "./lcm-context.js";
import { createCrossIdentitySyncRepository } from "./cross-identity-sync-repository.js";
import {
  createCuratedMemoryRepository,
  suppressCuratedMemoryWithoutActiveEvidenceWithClient
} from "./curated-memory-repository.js";
import { activeCuratedMemoryEvidencePredicate } from "./curated-memory-policy.js";
import { createDeviceCredentialRepository } from "./device-credential-repository.js";
import {
  createEncryptedPayloadRepository,
  upsertEncryptedFieldPayloadWithClient
} from "./encrypted-payload-repository.js";
import { createExternalAuthRepository } from "./external-auth-repository.js";
import { createHighRiskActionRepository } from "./high-risk-action-repository.js";
import { createLocalEmbeddingStatusRepository } from "./local-embedding-status-repository.js";
import { createManagedConversationForkRepository } from "./managed-conversation-fork-repository.js";
import { createManagedConversationRepository } from "./managed-conversation-repository.js";
import { createManagedTerminalRepository } from "./managed-terminal-repository.js";
import { createDevelopmentWorkspaceSnapshotRepository } from "./development-workspace-snapshot-repository.js";
import { createManagedConversationTransferRepository } from "./managed-conversation-transfer-repository.js";
import { createMemoryNodeRepository } from "./memory-node-repository.js";
import {
  retrieveCanonicalEventContext,
  retrievalContextKey
} from "./retrieval-event-context.js";
import { createMemoryQuestionRepository } from "./memory-question-repository.js";
import { createMemoryAnswerTaskRepository } from "./memory-answer-task-repository.js";
import { createPersonalDeviceSyncRepository } from "./personal-device-sync-repository.js";
import { createPersonalDeviceSyncLocalRepository } from "./personal-device-sync-local-repository.js";
import { hasImportedProjection } from "./replica-projection.js";
import { createPersonalDeviceArtifactRepository } from "./personal-device-artifact-repository.js";
import { createPersonalProjectSelectionRepository } from "./personal-project-selection-repository.js";
import { createPersonalDeviceSyncLifecycleRepository } from "./personal-device-sync-lifecycle-repository.js";
import { createPersonalDeviceSyncRelayRepository } from "./personal-device-sync-relay-repository.js";
import { createSettingsRepository } from "./settings-repository.js";
import { createSavepointPool } from "./savepoint-pool.js";
import { createSharedMemoryRepository } from "./shared-memory-repository.js";
import { createTeamAccessRepository } from "./team-access-repository.js";
import { createTeamConversationSourceRepository } from "./team-conversation-source-repository.js";
import {
  isGenericDevelopmentActivity,
  presentMemoryText
} from "./presentation.js";
import {
  isRecord,
  stringField,
  looksLikeToolPayloadText,
  truncateDisplayText
} from "./value-helpers.js";
import { createUserApiTokenRepository } from "./user-api-token-repository.js";
import {
  createWorkflowTokenUsageRepository,
  insertProjectedUsage
} from "./workflow-token-usage-repository.js";
import {
  codexIdePromptUserText,
  countTokensForModel as defaultCountTokensForModel,
  estimateTokens,
  LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
  lcmLexicalAnchorGroundingPayloads,
  normalizeStoredLcmSummary,
  resolveTokenEncodingForModel,
  structuredLcmSummarySchema,
  tokenCounterIdentity,
  validateLcmLexicalAnchors,
  type LcmSourceItem
} from "@koed-labs/core";
import type {
  CompactionResult,
  ExpandedMemoryNode,
  MemoryActor,
  MemoryEngineRepository,
  MemoryEventRecord,
  MemoryEventType,
  MemorySearchResult,
  RetrievalMetadata
} from "@koed-labs/core";
import {
  classifyApprovalActivity,
  canonicalizePdsJson,
  decideConversationItemPresentation,
  DEFAULT_EMBEDDING_QUERY_INSTRUCTION,
  formatEmbeddingRetrievalQuery,
  matchesEmbeddingResponse,
  resolveSupportedEmbeddingModelConfig,
  pdsArtifactCompatibilityHash,
  lcmCompactionQueueJobId,
  type EnvelopeEncryptionProvider,
  type ConversationPresentationDecision,
  type KoedWorkClass
} from "@koed-labs/shared";

import type {
  ActorContext,
  WorkflowTokenUsageInput,
  CaptureMethod,
  ConversationItemInput,
  ConversationProjectionResult,
  EmbeddableSourceType,
  LcmGraphEvent,
  LcmGraphNode,
  LcmGraphNodeDetail,
  LcmGraphProjectThreads,
  LcmGraphThread,
  LcmNodeForSummarization,
  LcmSummaryWorkClaim,
  MemorySourceRepository,
  SemanticMemoryRebuildResult,
  SourceAiClient,
  SourceRuntime,
  Visibility,
  ConversationProjectionBacklog
} from "./types.js";
import { NORMALIZED_IMPORT_SOURCE_ADAPTER } from "./types.js";

export interface MemorySourceRepositoryOptions {
  envelopeEncryptionProvider?: EnvelopeEncryptionProvider;
  teamEnvelopeEncryptionProvider?: EnvelopeEncryptionProvider;
  ownerPrivateReplicaEnvelopeEncryptionProvider?: EnvelopeEncryptionProvider;
  encryptedMemoryQuestionSearchBatchSize?: number;
}

interface LcmNodeForSummarizationRow {
  id: string;
  owner_user_id: string | null;
  visibility: Visibility;
  kind: "leaf" | "rollup";
  depth: number;
  summary_text: string;
  source_items_json: LcmSourceItem[];
  source_token_estimate: number | null;
  summary_token_estimate: number | null;
  summary_model: string | null;
  summary_prompt_version: string | null;
  summary_structured_json: Record<string, unknown> | null;
  summary_structured_schema_version: string | null;
  lcm_algorithm_version: string | null;
}

type ConversationProjectionBoundary = {
  visibility: Visibility;
  sessionIdentity: string;
  turnIdentity: string;
  threadIdentity: string;
  projectIdentity: string;
  key: string;
  scopeKey: string;
};

type SupportingContextProjectionItem = {
  row: ConversationProjectionRawRow;
  sourceIds: string[];
  content: string;
};

type SupportingContextItem = {
  sourceId: string;
  sourceRole: "supporting_context";
  contextKind: "ide_client_context";
  label: string;
  text: string;
};

const jsonbParam = (value: unknown): string | null =>
  value === undefined || value === null ? null : JSON.stringify(value);

const getStringField = (
  value: Record<string, unknown>,
  key: string
): string | null => {
  const field = value[key];
  return typeof field === "string" && field.trim() ? field : null;
};

const mapLcmGraphNode = (row: {
  id: string;
  owner_user_id: string | null;
  visibility: Visibility;
  kind: "leaf" | "rollup";
  depth: number;
  summary_text: string;
  created_at: Date;
  updated_at: Date;
  invalidated_at: Date | null;
  invalidation_reason: string | null;
  source_event_count: number | null;
  source_token_estimate: number | null;
  summary_token_estimate: number | null;
  summary_model: string | null;
  summary_prompt_version: string | null;
  summary_structured_json?: Record<string, unknown> | null;
  summary_structured_schema_version?: string | null;
  lcm_algorithm_version: string | null;
  summary_corrected_at?: Date | null;
  summary_corrected_by_user_id?: string | null;
  project_id: string | null;
  project_name: string | null;
  project_path: string | null;
  session_id: string | null;
  thread_id: string | null;
  thread_name: string | null;
  embedding_count: string | number | null;
}): LcmGraphNode => ({
  id: row.id,
  kind: row.kind,
  depth: row.depth,
  summaryText: row.summary_text,
  summaryStatus: row.summary_model ? "summarized" : "pending",
  visibility: row.visibility,
  ownerUserId: row.owner_user_id,
  projectId: row.project_id,
  projectName: row.project_name,
  projectPath: row.project_path,
  sessionId: row.session_id,
  threadId: row.thread_id,
  threadName: row.thread_name,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  invalidatedAt: row.invalidated_at?.toISOString() ?? null,
  invalidationReason: row.invalidation_reason,
  sourceEventCount: row.source_event_count ?? 0,
  sourceTokenEstimate: row.source_token_estimate,
  summaryTokenEstimate: row.summary_token_estimate,
  summaryModel: row.summary_model,
  summaryPromptVersion: row.summary_prompt_version,
  summaryStructuredJson: row.summary_structured_json ?? null,
  summaryStructuredSchemaVersion: row.summary_structured_schema_version ?? null,
  lcmAlgorithmVersion: row.lcm_algorithm_version,
  embeddingCount: Number(row.embedding_count ?? 0),
  summaryCorrectedAt: row.summary_corrected_at?.toISOString() ?? null,
  summaryCorrectedByUserId: row.summary_corrected_by_user_id ?? null
});

const mapLcmGraphEvent = (row: {
  id: string;
  owner_user_id?: string | null;
  actor: string | null;
  event_type: string;
  source_runtime: SourceRuntime | null;
  capture_method: CaptureMethod;
  model: string | null;
  project_id: string | null;
  project_name: string | null;
  project_path: string | null;
  session_id: string | null;
  thread_id: string | null;
  thread_name: string | null;
  source_event_time: Date | null;
  source_sequence: number | string | null;
  captured_at: Date;
  created_at: Date;
  visibility: Visibility;
  invalidated_at: Date | null;
  invalidation_reason: string | null;
  content: string | null;
  metadata: Record<string, unknown> | null;
  linked_node_ids: string[] | null;
  includeContent?: boolean;
  includeRaw?: boolean;
}): LcmGraphEvent => {
  const content = row.content ?? "";
  const sourceSequence =
    row.source_sequence === null
      ? null
      : typeof row.source_sequence === "number"
        ? row.source_sequence
        : Number.parseInt(row.source_sequence, 10);
  const timestamp = (row.source_event_time ?? row.captured_at).toISOString();
  return {
    id: row.id,
    actor: row.actor,
    eventType: row.event_type,
    sourceRuntime: row.source_runtime,
    captureMethod: row.capture_method,
    model: row.model,
    projectId: row.project_id,
    projectName: row.project_name,
    projectPath: row.project_path,
    sessionId: row.session_id,
    threadId: row.thread_id,
    threadName: row.thread_name,
    timestamp,
    sourceEventTime: row.source_event_time?.toISOString() ?? null,
    sourceSequence: Number.isFinite(sourceSequence) ? sourceSequence : null,
    capturedAt: row.captured_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    visibility: row.visibility,
    invalidatedAt: row.invalidated_at?.toISOString() ?? null,
    invalidationReason: row.invalidation_reason,
    contentPreview: truncateDisplayText(content, 220),
    ...(row.includeContent ? { content } : {}),
    ...(row.includeRaw ? { rawContent: content } : {}),
    metadata: row.metadata ?? {},
    linkedNodeIds: row.linked_node_ids ?? []
  };
};

const mapLcmGraphThreadRow = (row: {
  historical_evidence_revision?: number | null;
  project_id: string;
  project_name: string;
  project_path: string | null;
  project_assignment_source: "detected" | "user_override" | null;
  captured_project_provenance: Record<string, unknown> | null;
  repository_assignment?: import("@koed-labs/shared").RepositoryAssignment;
  thread_id: string;
  thread_name: string;
  session_id: string | null;
  source_ai_client: SourceAiClient | null;
  origin_device_id?: string | null;
  logical_memory_id?: string | null;
  source_references?: LcmGraphThread["sourceReferences"];
  event_count: string | number;
  invalidated_count: string | number;
  latest_at: Date;
  sample: string | null;
  thread_kind: "conversation" | "subagent" | null;
  parent_thread_id: string | null;
  parent_session_id: string | null;
}): LcmGraphThread & { projectPath: string | null } => {
  const provenance = {
    project_name: row.project_name,
    project_path: row.project_path
  };
  const presentedName = presentMemoryText(row.thread_name, provenance);
  const name =
    presentedName === "Captured memory." ||
    isGenericDevelopmentActivity(presentedName, provenance)
      ? "Untitled conversation"
      : truncateDisplayText(presentedName, 120);
  const presentedSample = row.sample
    ? presentMemoryText(row.sample, provenance)
    : "";
  const sample =
    presentedSample === "Captured memory."
      ? ""
      : truncateDisplayText(presentedSample, 220);
  return {
    id: row.thread_id,
    name,
    sessionId: row.session_id,
    logicalMemoryId: row.logical_memory_id ?? null,
    sourceReferences: row.source_references,
    sourceAiClient: row.source_ai_client,
    originDeviceId: row.origin_device_id ?? null,
    projectId: row.project_id,
    projectName: row.project_name,
    projectPath: row.project_path,
    projectAssignmentSource: row.project_assignment_source,
    capturedProjectProvenance: row.captured_project_provenance ?? {},
    repositoryAssignment: row.repository_assignment,
    ...(row.historical_evidence_revision != null
      ? { historicalEvidenceRevision: row.historical_evidence_revision }
      : {}),
    eventCount: Number(row.event_count),
    invalidatedCount: Number(row.invalidated_count),
    latestAt: row.latest_at.toISOString(),
    sample,
    threadKind: row.thread_kind ?? "conversation",
    parentThreadId: row.parent_thread_id,
    parentSessionId: row.parent_session_id
  };
};

const numberField = (
  value: Record<string, unknown>,
  key: string
): number | null => {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : null;
};

const stringFromNestedField = (
  value: unknown,
  path: string[]
): string | null => {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) {
      return null;
    }
    current = current[key];
  }
  return typeof current === "string" && current.trim() ? current : null;
};

const normalizeProjectionText = (value: string | null): string | null => {
  const normalized = value?.trim();
  return normalized ? normalized : null;
};

const joinProjectionTexts = (values: string[]): string | null =>
  normalizeProjectionText(values.map((value) => value.trim()).join("\n\n"));

const DERIVED_SOURCE_ROLE = "derived_from";
const SUPPORTING_CONTEXT_SOURCE_ROLE = "supporting_context";
const IDE_CLIENT_CONTEXT_KIND = "ide_client_context";

const additionalContextContainer = (
  rawJson: unknown
): Record<string, unknown> | null => {
  const raw = isRecord(rawJson) ? rawJson : null;
  const payload = raw && isRecord(raw.payload) ? raw.payload : raw;
  const params = payload && isRecord(payload.params) ? payload.params : null;
  const item =
    (params && isRecord(params.item) ? params.item : null) ??
    (payload && isRecord(payload.item) ? payload.item : null);
  for (const candidate of [
    params?.additionalContext,
    payload?.additionalContext,
    raw?.additionalContext,
    item?.additionalContext
  ]) {
    if (isRecord(candidate)) {
      return candidate;
    }
  }
  return null;
};

const additionalContextEntryText = (
  key: string,
  value: unknown
): string | null => {
  if (typeof value === "string") {
    return normalizeProjectionText(value);
  }
  if (!isRecord(value)) {
    return null;
  }
  const text = normalizeProjectionText(
    typeof value.value === "string"
      ? value.value
      : typeof value.text === "string"
        ? value.text
        : typeof value.content === "string"
          ? value.content
          : null
  );
  if (!text) {
    return null;
  }
  const kind = stringField(value, "kind");
  const label = [key, kind].filter(Boolean).join(" ");
  return label ? `${label}\n${text}` : text;
};

const additionalContextText = (rawJson: unknown): string | null => {
  const container = additionalContextContainer(rawJson);
  if (!container) {
    return null;
  }
  return joinProjectionTexts(
    Object.entries(container)
      .map(([key, value]) => additionalContextEntryText(key, value))
      .filter((value): value is string => Boolean(value))
  );
};

const metadataMarksIdeClientContext = (
  metadata: Record<string, unknown> | null
): boolean => {
  const contextKind = stringField(metadata ?? {}, "contextKind");
  const sourceRole = stringField(metadata ?? {}, "sourceRole");
  const transcriptType = stringField(metadata ?? {}, "transcriptType");
  return (
    contextKind === IDE_CLIENT_CONTEXT_KIND ||
    sourceRole === SUPPORTING_CONTEXT_SOURCE_ROLE ||
    transcriptType === "ide_context" ||
    transcriptType === "client_context" ||
    transcriptType === "additional_context" ||
    transcriptType === "application_context"
  );
};

const projectionIsIdeClientContext = (row: {
  metadata?: Record<string, unknown> | null;
}): boolean => metadataMarksIdeClientContext(row.metadata ?? null);

const textFromReasoningSummaryValue = (value: unknown): string | null => {
  if (typeof value === "string") {
    return normalizeProjectionText(value);
  }
  if (!isRecord(value)) {
    return null;
  }
  return (
    stringField(value, "text") ??
    stringField(value, "summaryText") ??
    stringField(value, "summary_text") ??
    stringField(value, "message")
  );
};

const reasoningSummaryTextFromItem = (
  item: Record<string, unknown> | null
): string | null => {
  if (!item) {
    return null;
  }
  const summary = item.summary ?? item.summary_text ?? item.summaryText;
  if (Array.isArray(summary)) {
    return joinProjectionTexts(
      summary
        .map(textFromReasoningSummaryValue)
        .filter((value): value is string => Boolean(value))
    );
  }
  return textFromReasoningSummaryValue(summary);
};

const projectionIsRawReasoningLabel = (label: string): boolean =>
  /reasoning[_/ -]?raw|raw[_/ -]?reasoning|raw[_/ -]?content|reasoningTextDelta|ReasoningTextDelta|reasoning[_/ -]?text[_/ -]?delta|ReasoningRawContent|ReasoningRawContentDelta/i.test(
    label
  );

const projectionIsReasoningLabel = (label: string): boolean =>
  /reasoning|thought/i.test(label);

const projectionIsExplicitReasoningSummaryLabel = (label: string): boolean =>
  /reasoning[_/ -]?summary|summary[_/ -]?reasoning|ReasoningSummary|thought[_/ -]?summary|summary[_/ -]?thought/i.test(
    label
  );

const tokenUsageBreakdown = (
  value: unknown
): {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
  totalTokens: number | null;
} | null => {
  if (!isRecord(value)) {
    return null;
  }
  const totalTokens = numberField(value, "totalTokens");
  const inputTokens = numberField(value, "inputTokens");
  const cachedInputTokens = numberField(value, "cachedInputTokens");
  const outputTokens = numberField(value, "outputTokens");
  const reasoningOutputTokens = numberField(value, "reasoningOutputTokens");
  if (
    totalTokens === null &&
    inputTokens === null &&
    cachedInputTokens === null &&
    outputTokens === null &&
    reasoningOutputTokens === null
  ) {
    return null;
  }
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens
  };
};

const tokenNumberField = (
  value: Record<string, unknown>,
  ...keys: string[]
): number | null => {
  for (const key of keys) {
    const direct = numberField(value, key);
    if (direct !== null) {
      return direct;
    }
  }
  return null;
};

const appServerTokenUsageFromRaw = (
  rawJson: unknown
): {
  modelContextWindow: number | null;
  last: ReturnType<typeof tokenUsageBreakdown>;
  total: ReturnType<typeof tokenUsageBreakdown>;
} | null => {
  if (!isRecord(rawJson)) {
    return null;
  }
  const params = isRecord(rawJson.params) ? rawJson.params : rawJson;
  const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : null;
  if (!tokenUsage) {
    return null;
  }
  return {
    modelContextWindow: numberField(tokenUsage, "modelContextWindow"),
    last: tokenUsageBreakdown(tokenUsage.last),
    total: tokenUsageBreakdown(tokenUsage.total)
  };
};

type TranscriptUsage = {
  occurrence?: string;
  model: string | null;
  modelContextWindow: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
  totalTokens: number | null;
};

// The live Claude SDK exposes blocks, while import and Pi retain the native
// envelope. Both adapters attach one response-level observation to a block.
const assistantTranscriptUsage = (
  row: ConversationProjectionRawRow
): TranscriptUsage | null => {
  if (
    !row.session_id ||
    row.session_metadata?.managedConversation === true ||
    !["transcript", "historical_import"].includes(row.source_transport) ||
    !(
      (row.source_kind === "pi" &&
        row.source_adapter_version === "pi-session-v1") ||
      (row.source_kind === "claude-code" &&
        row.source_adapter_version === "claude-code-transcript-v1")
    )
  )
    return null;
  const usage = row.metadata?.transcriptUsage;
  if (
    !isRecord(usage) ||
    typeof usage.occurrence !== "string" ||
    !/^[0-9a-f]{64}$/.test(usage.occurrence)
  )
    return null;
  const fields = [
    usage.inputTokens,
    usage.cachedInputTokens,
    usage.outputTokens,
    usage.reasoningOutputTokens,
    usage.totalTokens
  ];
  if (
    fields.every((n) => n === null) ||
    !fields.every(
      (n) =>
        n === null ||
        (typeof n === "number" &&
          Number.isInteger(n) &&
          n >= 0 &&
          n <= 2147483647)
    )
  )
    return null;
  return {
    occurrence: usage.occurrence,
    model:
      typeof usage.model === "string" && usage.model.length <= 512
        ? usage.model
        : null,
    modelContextWindow: null,
    inputTokens: numberField(usage, "inputTokens"),
    cachedInputTokens: numberField(usage, "cachedInputTokens"),
    outputTokens: numberField(usage, "outputTokens"),
    reasoningOutputTokens: numberField(usage, "reasoningOutputTokens"),
    totalTokens: numberField(usage, "totalTokens")
  };
};

const transcriptTokenUsageFromRaw = (
  rawJson: unknown
): TranscriptUsage | null => {
  if (!isRecord(rawJson)) {
    return null;
  }
  const payload = isRecord(rawJson.payload) ? rawJson.payload : rawJson;
  const type =
    stringField(payload, "type") ??
    stringField(rawJson, "type") ??
    stringField(payload, "event") ??
    stringField(rawJson, "event");
  if (!type || !/token[_-]?count/i.test(type)) {
    return null;
  }
  const info = isRecord(payload.info) ? payload.info : null;
  const usage = isRecord(payload.usage)
    ? payload.usage
    : isRecord(payload.token_count)
      ? payload.token_count
      : isRecord(payload.tokenCount)
        ? payload.tokenCount
        : isRecord(payload.info) && isRecord(payload.info.last_token_usage)
          ? payload.info.last_token_usage
          : payload;
  const inputTokens = tokenNumberField(
    usage,
    "inputTokens",
    "input_tokens",
    "promptTokens",
    "prompt_tokens"
  );
  const cachedInputTokens = tokenNumberField(
    usage,
    "cachedInputTokens",
    "cached_input_tokens",
    "cachedPromptTokens",
    "cached_prompt_tokens"
  );
  const outputTokens = tokenNumberField(
    usage,
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens"
  );
  const reasoningOutputTokens = tokenNumberField(
    usage,
    "reasoningOutputTokens",
    "reasoning_output_tokens",
    "reasoningTokens",
    "reasoning_tokens"
  );
  const totalTokens =
    tokenNumberField(usage, "totalTokens", "total_tokens", "tokens") ??
    [inputTokens, outputTokens].reduce<number | null>((sum, value) => {
      if (value === null) {
        return sum;
      }
      return (sum ?? 0) + value;
    }, null);
  if (
    inputTokens === null &&
    cachedInputTokens === null &&
    outputTokens === null &&
    reasoningOutputTokens === null &&
    totalTokens === null
  ) {
    return null;
  }
  return {
    model:
      stringField(usage, "model") ??
      stringField(payload, "model") ??
      stringField(rawJson, "model"),
    modelContextWindow:
      tokenNumberField(
        usage,
        "modelContextWindow",
        "model_context_window",
        "contextWindow",
        "context_window"
      ) ??
      tokenNumberField(
        info ?? {},
        "modelContextWindow",
        "model_context_window",
        "contextWindow",
        "context_window"
      ),
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens
  };
};

const providerTokenUsageIdempotencyKey = (input: {
  sessionId: string | null;
  turnId: string | null;
  scope: "last" | "total";
  occurrenceIdentity: string;
}): string => {
  if (!input.sessionId || !input.turnId) {
    return `token:${input.occurrenceIdentity}:${input.scope}`;
  }
  const occurrenceFingerprint = createHash("sha256")
    .update(input.occurrenceIdentity)
    .digest("hex");
  return `token:provider:${input.sessionId}:${input.turnId}:${input.scope}:${occurrenceFingerprint}`;
};

const conversationItemContent = (row: {
  source_event_type?: string | null;
  source_record_type?: string;
  metadata?: Record<string, unknown> | null;
  raw_text: string | null;
  raw_json: unknown;
}): string | null => {
  const raw = isRecord(row.raw_json) ? row.raw_json : null;
  const payload = raw && isRecord(raw.payload) ? raw.payload : raw;
  const label =
    row.source_event_type !== undefined && row.source_record_type !== undefined
      ? projectionLabelForConversationItem({
          source_event_type: row.source_event_type,
          source_record_type: row.source_record_type,
          metadata: row.metadata ?? null
        })
      : "";
  const params = payload && isRecord(payload.params) ? payload.params : null;
  const item =
    (params && isRecord(params.item) ? params.item : null) ??
    (payload && isRecord(payload.item) ? payload.item : null) ??
    (payload && isRecord(payload) ? payload : null);
  if (projectionIsIdeClientContext(row)) {
    return additionalContextText(row.raw_json) ?? row.raw_text?.trim() ?? null;
  }
  if (projectionIsReasoningLabel(label)) {
    if (projectionIsRawReasoningLabel(label)) {
      return null;
    }
    return (
      reasoningSummaryTextFromItem(item) ??
      (projectionIsExplicitReasoningSummaryLabel(label)
        ? row.raw_text?.trim()
        : null) ??
      null
    );
  }
  if (item && /^reasoning$/i.test(stringField(item, "type") ?? "")) {
    return reasoningSummaryTextFromItem(item);
  }
  if (row.raw_text?.trim()) {
    return codexIdePromptUserText(row.raw_text.trim());
  }
  if (!payload) {
    return null;
  }
  const appServerParams = params;
  if (appServerParams) {
    for (const path of [
      ["delta"],
      ["text"],
      ["content"],
      ["message"],
      ["item", "text"],
      ["item", "content"],
      ["item", "message"]
    ]) {
      const value = stringFromNestedField(appServerParams, path);
      if (value) {
        return codexIdePromptUserText(value);
      }
    }
  }
  for (const key of ["message", "text", "content", "delta"]) {
    const value = stringField(payload, key);
    if (value) {
      return codexIdePromptUserText(value);
    }
  }
  const nestedItem = isRecord(payload.item) ? payload.item : null;
  const nestedText = nestedItem ? stringField(nestedItem, "text") : null;
  return nestedText ? codexIdePromptUserText(nestedText) : null;
};

const providerConversationItemFromRaw = (
  rawJson: unknown
): Record<string, unknown> | null => {
  const raw = isRecord(rawJson) ? rawJson : null;
  if (!raw) {
    return null;
  }
  const container = isRecord(raw.payload)
    ? raw.payload
    : isRecord(raw.params)
      ? raw.params
      : raw;
  return isRecord(container.item) ? container.item : container;
};

const providerConversationRoleFromRaw = (rawJson: unknown): string | null => {
  const item = providerConversationItemFromRaw(rawJson);
  return (
    stringField(item ?? {}, "role") ??
    (item && isRecord(item.message) ? stringField(item.message, "role") : null)
  );
};

const actorFromConversationItem = (row: {
  source_event_type: string | null;
  source_record_type: string;
  metadata: Record<string, unknown> | null;
  raw_json?: unknown;
}): MemoryActor | null => {
  const metadata = row.metadata ?? {};
  const role = providerConversationRoleFromRaw(row.raw_json)?.toLowerCase();
  const transcriptType =
    stringField(metadata, "transcriptType") ??
    row.source_event_type ??
    row.source_record_type;
  if (role === "developer" || role === "system") {
    return "system";
  }
  if (role === "user") {
    return stringField(metadata, "threadKind") === "subagent"
      ? "agent"
      : "user";
  }
  if (role === "assistant") {
    return stringField(metadata, "threadKind") === "subagent"
      ? "subagent"
      : "agent";
  }
  if (
    /developer|instruction|rolling[_ -]?context|context[_ -]?summary/i.test(
      transcriptType
    )
  ) {
    return "system";
  }
  if (/user/i.test(transcriptType)) {
    return "user";
  }
  if (/subagent/i.test(transcriptType)) {
    return "subagent";
  }
  if (/agent|assistant|reasoning|thought/i.test(transcriptType)) {
    return "agent";
  }
  if (
    /^(plan|filechange|websearch|imageview|imagegeneration|contextcompaction|subagentactivity)$/i.test(
      transcriptType
    )
  ) {
    return "agent";
  }
  if (/tool|function_call|custom_tool/i.test(transcriptType)) {
    return "tool";
  }
  if (
    /filechange|websearch|imageview|imagegeneration|plan/i.test(transcriptType)
  ) {
    return /plan/i.test(transcriptType) ? "agent" : "tool";
  }
  if (
    /lifecycle|task_|turn[/_-]|token|context|compaction|unknown/i.test(
      transcriptType
    )
  ) {
    return "system";
  }
  if (/system/i.test(transcriptType)) {
    return "system";
  }
  return null;
};

const messageRoleForActor = (
  actor: MemoryActor | null
): "user" | "assistant" | "system" | "tool" | null => {
  if (actor === "user" || actor === "system" || actor === "tool") {
    return actor;
  }
  if (actor === "agent" || actor === "assistant" || actor === "subagent") {
    return "assistant";
  }
  return null;
};

const projectionTranscriptItemIdFor = (row: {
  source_sequence: number | null;
  metadata: Record<string, unknown> | null;
}): string | null => {
  const metadata = row.metadata ?? {};
  const stableItemId = stringField(metadata, "canonicalStableItemId");
  if (stableItemId) {
    return `${stableItemId}:${stringField(metadata, "canonicalConversationItemKind") ?? "item"}`;
  }
  return row.source_sequence === null ? null : String(row.source_sequence);
};

type ConversationProjectionPolicy = {
  presentation: ConversationPresentationDecision;
  createMessage: boolean;
  createToolEvent: boolean;
  createMemoryEvent: boolean;
  includeInEmbedding: boolean;
  includeInLcm: boolean;
  policyKey: string | null;
  reason: string;
};

type ConversationProjectionPolicyRule = {
  sourceKind: string;
  sourceAdapterVersion: string;
  transcriptType: string;
  createMemoryEvent: boolean;
  includeInEmbedding: boolean;
  includeInLcm: boolean;
  enabled: boolean;
};

type ConversationProjectionPolicySnapshot = {
  revision: number;
  rules: Map<string, ConversationProjectionPolicyRule>;
};

const projectionPolicyRuleMapKey = (
  sourceKind: string,
  sourceAdapterVersion: string,
  transcriptType: string
): string =>
  JSON.stringify([
    sourceKind,
    sourceAdapterVersion,
    normalizeProjectionRuleKey(transcriptType)
  ]);

type ConversationProjectionCandidate = {
  logicalItem: LogicalConversationProjectionItem;
  row: ConversationProjectionRawRow;
  sourceIds: string[];
  content: string | null;
  actorType: MemoryActor | null;
  messageRole: "user" | "assistant" | "system" | "tool" | null;
  tokenUsage: ReturnType<typeof appServerTokenUsageFromRaw>;
  transcriptTokenUsage: ReturnType<typeof transcriptTokenUsageFromRaw>;
  projectionMetadata: Record<string, unknown>;
  projectionPolicy: ConversationProjectionPolicy;
  turnCompleteSealReason: SemanticBundleSealReason | null;
  boundary: ConversationProjectionBoundary;
  semanticUnitType: ConversationSemanticUnitType | null;
  semanticItem: ConversationSemanticProjectionItem | null;
  disposition: ConversationProjectionDisposition;
  selectionUnitId: string;
  selectionUnitSealParked: boolean;
};

type ConversationProjectionDisposition =
  | "raw_only"
  | "ready_for_semantic_projection"
  | "waiting_for_agent_seal";

const historicalProjectionAdvisoryLockId = "5279723041804876641";

type AgentSemanticQueueResult =
  | "waiting_for_agent_seal"
  | "projected_by_token_limit";

const projectionLabelForConversationItem = (row: {
  source_event_type: string | null;
  source_record_type: string;
  metadata: Record<string, unknown> | null;
}): string => {
  const metadata = row.metadata ?? {};
  return [
    row.source_record_type,
    row.source_event_type,
    stringField(metadata, "transcriptType"),
    stringField(metadata, "transcriptParentType"),
    stringField(metadata, "toolEventKind")
  ]
    .filter((value): value is string => Boolean(value))
    .join(" ");
};

const normalizeProjectionRuleKey = (value: string | null | undefined): string =>
  value?.trim().toLowerCase() ?? "";

const projectionRuleKeyForConversationItem = (row: {
  source_event_type: string | null;
  source_record_type: string;
  metadata: Record<string, unknown> | null;
}): string =>
  normalizeProjectionRuleKey(
    (stringField(row.metadata ?? {}, "workflow")
      ? `workflow:${stringField(row.metadata ?? {}, "workflow")}`
      : null) ??
      stringField(row.metadata ?? {}, "transcriptType") ??
      row.source_event_type ??
      row.source_record_type
  );

const roleDerivedProjectionRuleKeyForConversationItem = (row: {
  source_event_type: string | null;
  source_record_type: string;
  metadata?: Record<string, unknown> | null;
  raw_json?: unknown;
}): string | null => {
  const item = providerConversationItemFromRaw(row.raw_json);
  const itemType = normalizeProjectionRuleKey(
    (item && stringField(item, "type")) ?? row.source_event_type
  );
  const role = normalizeProjectionRuleKey(
    (item && stringField(item, "role")) ??
      (item && isRecord(item.message)
        ? stringField(item.message, "role")
        : null)
  );
  if (role === "developer") {
    return "developer_message";
  }
  if (role === "system") {
    return "system_message";
  }
  if (role === "assistant") {
    return "assistant_message";
  }
  if (role === "user") {
    if (
      normalizeProjectionRuleKey(row.source_record_type) === "response_item" &&
      !stringField(item ?? {}, "client_id") &&
      !stringField(item ?? {}, "clientId")
    ) {
      return "managed_context_user";
    }
    return "user_message";
  }
  if (itemType !== "message") {
    return null;
  }
  return null;
};

const projectionRuleLookupKeysForConversationItem = (row: {
  source_event_type: string | null;
  source_record_type: string;
  metadata: Record<string, unknown> | null;
  raw_json?: unknown;
}): string[] => {
  const primaryKey = projectionRuleKeyForConversationItem(row);
  const roleDerivedKey = roleDerivedProjectionRuleKeyForConversationItem(row);
  return uniqueOrderedStrings(
    [
      roleDerivedKey,
      primaryKey && primaryKey !== "message" ? primaryKey : null,
      primaryKey,
      stringField(row.metadata ?? {}, "workflow")
        ? `workflow:${stringField(row.metadata ?? {}, "workflow")}`
        : null,
      stringField(row.metadata ?? {}, "toolEventKind"),
      row.source_event_type,
      row.source_record_type
    ].map(normalizeProjectionRuleKey)
  ).filter(Boolean);
};

const loadConversationProjectionPolicyRules = async (
  client: pg.Pool | pg.PoolClient
): Promise<ConversationProjectionPolicySnapshot> => {
  const state = await client.query<{ revision: string }>(
    "select revision::text as revision from projection_policy_state where id = 1"
  );
  const rows = await client.query<{
    source_kind: string;
    source_adapter_version: string;
    transcript_type: string;
    create_memory_event: boolean;
    include_in_embedding: boolean;
    include_in_lcm: boolean;
    enabled: boolean;
  }>(
    `
      select
        source_kind,
        source_adapter_version,
        transcript_type,
        create_memory_event,
        include_in_embedding,
        include_in_lcm,
        enabled
      from projection_policy_rules
    `
  );
  return {
    revision: Number(state.rows[0]?.revision ?? 0),
    rules: new Map(
      rows.rows.map((row) => [
        projectionPolicyRuleMapKey(
          row.source_kind,
          row.source_adapter_version,
          row.transcript_type
        ),
        {
          sourceKind: row.source_kind,
          sourceAdapterVersion: row.source_adapter_version,
          transcriptType: row.transcript_type,
          createMemoryEvent: row.create_memory_event,
          includeInEmbedding: row.include_in_embedding,
          includeInLcm: row.include_in_lcm,
          enabled: row.enabled
        }
      ])
    )
  };
};

const classifyConversationItemProjection = (
  row: {
    source_kind: string;
    source_adapter_version: string;
    source_event_type: string | null;
    source_record_type: string;
    external_turn_id: string | null;
    session_metadata: Record<string, unknown> | null;
    metadata: Record<string, unknown> | null;
    raw_json: unknown;
  },
  input: {
    actorType: MemoryActor | null;
    content: string | null;
    projectionRules: Map<string, ConversationProjectionPolicyRule>;
    presentationPolicy: ConversationPresentationPolicySnapshot;
  }
): ConversationProjectionPolicy => {
  const base = {
    presentation: {
      mode: "hidden",
      renderer: "generic",
      policyKey: null,
      policyRevision: input.presentationPolicy.revision,
      reason: "not-presentable"
    } satisfies ConversationPresentationDecision,
    createMessage: false,
    createToolEvent: false,
    createMemoryEvent: false,
    includeInEmbedding: false,
    includeInLcm: false,
    policyKey: null,
    reason: "not-projectable"
  };
  const approvalActivity = classifyApprovalActivity({
    metadata: row.metadata
  });
  if (approvalActivity) {
    return {
      ...base,
      policyKey: "approval_activity",
      reason: approvalActivity.exclusionReason
    };
  }
  if (projectionIsIdeClientContext(row)) {
    return { ...base, reason: "ide-client-supporting-context" };
  }
  if (
    row.session_metadata?.managedConversation === true &&
    !row.external_turn_id
  ) {
    return { ...base, reason: "managed-thread-level-provenance" };
  }
  const lookupKeys = projectionRuleLookupKeysForConversationItem(row);
  const presentationForAdapter = (
    sourceKind: string,
    sourceAdapterVersion: string
  ) =>
    decideConversationItemPresentation({
      sourceKind,
      sourceAdapterVersion,
      lookupItemTypes: lookupKeys,
      policyRevision: input.presentationPolicy.revision,
      rules: input.presentationPolicy.rules
    });
  const directPresentation = presentationForAdapter(
    row.source_kind,
    row.source_adapter_version
  );
  const presentation = directPresentation.reason.startsWith(
    "presentation-policy-missing:"
  )
    ? row.source_kind === NORMALIZED_IMPORT_SOURCE_ADAPTER.sourceKind &&
      row.source_adapter_version ===
        NORMALIZED_IMPORT_SOURCE_ADAPTER.sourceAdapterVersion
      ? presentationForAdapter(
          row.source_kind,
          NORMALIZED_IMPORT_SOURCE_ADAPTER.projectionPolicyEquivalentAdapterVersion
        )
      : row.source_kind === "codex" &&
          row.source_adapter_version !== "codex-transcript-v1"
        ? presentationForAdapter("codex", "codex-transcript-v1")
        : directPresentation
    : directPresentation;
  const findRule = (sourceAdapterVersion: string) =>
    lookupKeys
      .map((key) =>
        input.projectionRules.get(
          projectionPolicyRuleMapKey(row.source_kind, sourceAdapterVersion, key)
        )
      )
      .find((rule): rule is ConversationProjectionPolicyRule => Boolean(rule));
  const matchedRule =
    findRule(row.source_adapter_version) ??
    (row.source_kind === NORMALIZED_IMPORT_SOURCE_ADAPTER.sourceKind &&
    row.source_adapter_version ===
      NORMALIZED_IMPORT_SOURCE_ADAPTER.sourceAdapterVersion
      ? findRule(
          NORMALIZED_IMPORT_SOURCE_ADAPTER.projectionPolicyEquivalentAdapterVersion
        )
      : undefined) ??
    (row.source_kind === "codex" &&
    row.source_adapter_version !== "codex-transcript-v1"
      ? findRule("codex-transcript-v1")
      : undefined);
  const hasContentAndActor = Boolean(input.content && input.actorType);
  const createMessage = Boolean(
    hasContentAndActor &&
    presentation.mode !== "hidden" &&
    ["message", "reasoning_summary"].includes(presentation.renderer) &&
    messageRoleForActor(input.actorType)
  );
  const createToolEvent = Boolean(
    hasContentAndActor &&
    presentation.mode !== "hidden" &&
    ["tool_call", "tool_result"].includes(presentation.renderer) &&
    input.actorType === "tool"
  );
  const createMemoryEvent = Boolean(
    hasContentAndActor && matchedRule?.enabled && matchedRule.createMemoryEvent
  );
  return {
    presentation,
    createMessage,
    createToolEvent,
    createMemoryEvent,
    includeInEmbedding:
      createMemoryEvent && Boolean(matchedRule?.includeInEmbedding),
    includeInLcm: createMemoryEvent && Boolean(matchedRule?.includeInLcm),
    policyKey: matchedRule?.transcriptType ?? null,
    reason: !hasContentAndActor
      ? `projection-policy-missing-content-or-actor:${matchedRule?.transcriptType ?? "unknown"}`
      : !matchedRule
        ? `projection-policy-missing:${projectionRuleKeyForConversationItem(row) || "unknown"}`
        : !matchedRule.enabled
          ? `projection-policy-disabled:${matchedRule.transcriptType}`
          : createMemoryEvent
            ? `projection-policy:${matchedRule.transcriptType}`
            : `projection-policy-raw-only:${matchedRule.transcriptType}`
  };
};

const conversationItemTurnCompleteSealReason = (row: {
  source_kind: string;
  source_adapter_version?: string;
  source_transport?: string;
  source_event_type: string | null;
  source_record_type: string;
  raw_json: unknown;
  metadata?: Record<string, unknown> | null;
}): SemanticBundleSealReason | null => {
  if (
    (row.source_adapter_version === "codex-app-server-conversation-v1" &&
      row.source_event_type === "turn/completed") ||
    ((row.source_adapter_version === "codex-transcript-v1" ||
      row.source_adapter_version === "codex-transcript-v2") &&
      (["task_complete", "turn_aborted"].includes(
        row.source_event_type ?? ""
      ) ||
        stringField(row.metadata ?? {}, "semanticControl") ===
          "turn_completed")) ||
    (row.source_adapter_version === "codex-hook-signal-v1" &&
      row.source_event_type === "turn_completed") ||
    (row.source_adapter_version === "claude-code-hook-signal-v1" &&
      row.source_event_type === "turn_completed") ||
    (["pi-session-v1", "claude-code-transcript-v1"].includes(
      row.source_adapter_version ?? ""
    ) &&
      stringField(row.metadata ?? {}, "semanticControl") ===
        "turn_completed") ||
    (row.source_transport === "transcript" &&
      row.source_event_type === "agent_message" &&
      row.source_adapter_version !== undefined &&
      findGrokBuildSourceAdapter(row.source_kind)?.sourceAdapterVersion ===
        row.source_adapter_version) ||
    isAntigravityTurnCompletion(row) ||
    (row.source_transport === "pds_relay" &&
      ["pds_session_closed", "pds_turn_completed"].includes(
        row.source_event_type ?? ""
      ))
  ) {
    return "turn_completed";
  }
  return null;
};

const projectionMaxTokens = (): number =>
  Math.min(
    Math.max(
      Number.parseInt(process.env.MEMORY_EVENT_MAX_TOKENS ?? "", 10) ||
        DEFAULT_MEMORY_EVENT_MAX_TOKENS,
      1
    ),
    QWEN_OPERATIONAL_MAX_TOKENS
  );

const projectionHardMaxTokens = (): number =>
  Math.min(
    Math.max(
      Number.parseInt(process.env.EMBEDDING_MAX_TOKENS ?? "", 10) ||
        DEFAULT_EMBEDDING_MAX_TOKENS,
      1
    ),
    QWEN_OPERATIONAL_MAX_TOKENS
  );

// Estimate the smallest prefix of whole sessions that could fill the row
// budget. The count deliberately overestimates eligibility: the selector
// below still applies every normal filter and verifies the prefix afterwards.
const historicalSessionPrefixSql = `
  session_prefix as (
    select pending.session_id,
      -- Keep every admission tie: event time ranks units within the tie.
      sum(pending.pending_rows) over (
        order by admission.first_at asc nulls last
        groups between unbounded preceding and 1 preceding
      ) as preceding_rows
    from historical_projection_backlog pending
    left join lateral (
      select history.import_observed_at as first_at
      from conversation_items history
      where history.owner_user_id = $1
        and history.session_id = pending.session_id
        and history.visibility = pending.visibility
        and history.import_observed_at is not null
        and history.memory_excluded_at is null and history.personal_deleted_at is null
      order by history.import_observed_at
      limit 1
    ) admission on true
    where pending.owner_user_id = $1
  ),`;

const historicalSessionFilterSql = `
  -- A sessionless row can share a boundary with a session via its external
  -- id. In that case use the unrestricted selector instead.
  and not exists (
    select 1 from conversation_items
    where owner_user_id = $1 and session_id is null
      and projection_work_class = 'historical_import_backfill'
      and projection_status in ('pending', 'error')
      and memory_excluded_at is null and personal_deleted_at is null
  )
  and ci.session_id = any(array(
    select session_id from session_prefix where coalesce(preceding_rows, 0) < $2
  ))`;

// Reject an inconclusive prefix before returning any payloads. The oldest
// parked unit can exceed the byte budget and will be read again on fallback.
const historicalPrefixSufficientSql = `
  and (
    not exists (select 1 from session_prefix where preceding_rows >= $2)
    or (
      (select count(*) from unit_items) >= $2
      and exists (select 1 from first_actionable_unit)
    )
  )`;

// Source records that complete a turn and seal its pending agent output.
const turnCompleteSignalSql = (alias: string): string => `
  (
    (${alias}.source_adapter_version = 'codex-app-server-conversation-v1'
      and ${alias}.source_event_type = 'turn/completed')
    or
    (${alias}.source_adapter_version in ('codex-transcript-v1', 'codex-transcript-v2')
      and ${alias}.source_event_type in ('task_complete', 'turn_aborted'))
    or
    (${alias}.source_adapter_version = 'codex-hook-signal-v1'
      and ${alias}.source_event_type = 'turn_completed')
    or
    (${alias}.source_adapter_version = 'claude-code-hook-signal-v1'
      and ${alias}.source_event_type = 'turn_completed')
    or
    (${alias}.source_adapter_version in ('pi-session-v1', 'claude-code-transcript-v1')
      and coalesce(${alias}.metadata ->> 'semanticControl' = 'turn_completed', false))
    or
    (${alias}.source_transport='transcript' and ${alias}.source_event_type='agent_message'
      and (${Object.values(grokBuildSourceAdapters)
        .map(
          (adapter) =>
            `(${alias}.source_kind='${adapter.sourceKind}' and ${alias}.source_adapter_version='${adapter.sourceAdapterVersion}')`
        )
        .join(" or ")}))
    or
    ${antigravityTurnCompletionSql(alias)}
    or
    (${alias}.source_transport = 'pds_relay'
      and ${alias}.source_event_type in ('pds_session_closed', 'pds_turn_completed'))
  )`;

const projectionAgentTurnStaleMs = (): number =>
  nonNegativeIntEnv(
    "MEMORY_AGENT_TURN_STALE_MS",
    DEFAULT_MEMORY_AGENT_TURN_STALE_MS
  );

const projectionRebuildMaxItems = (): number =>
  Math.min(
    Math.max(
      Number.parseInt(
        process.env.MEMORY_PROJECTION_REBUILD_MAX_ITEMS ?? "",
        10
      ) || 10_000,
      1
    ),
    100_000
  );

const DEFAULT_SEMANTIC_MEMORY_REBUILD_DEBOUNCE_MS = 5 * 60 * 1000;

const semanticMemoryRebuildDebounceMs = (): number =>
  nonNegativeIntEnv(
    "SEMANTIC_MEMORY_REBUILD_DEBOUNCE_MS",
    DEFAULT_SEMANTIC_MEMORY_REBUILD_DEBOUNCE_MS
  );

const conversationProjectionBoundary = (
  row: ConversationProjectionRawRow
): ConversationProjectionBoundary => {
  const visibility = row.visibility;
  const sessionIdentity =
    row.session_id ?? row.external_session_id ?? "sessionless";
  const turnIdentity = row.turn_id ?? row.external_turn_id ?? "turnless";
  const threadIdentity = row.external_thread_id ?? "threadless";
  const projectIdentity = canonicalProjectId({
    metadata: row.metadata,
    sessionId: row.session_id,
    sessionProjectId: row.session_project_id,
    sessionCwd: row.session_cwd
  });
  return {
    visibility,
    sessionIdentity,
    turnIdentity,
    threadIdentity,
    projectIdentity,
    key: [
      visibility,
      sessionIdentity,
      turnIdentity,
      threadIdentity,
      projectIdentity
    ].join(":"),
    scopeKey: [
      visibility,
      sessionIdentity,
      threadIdentity,
      projectIdentity
    ].join(":")
  };
};

const conversationSemanticBoundaryKey = (
  item: ConversationSemanticProjectionItem
): string => conversationProjectionBoundary(item.row).key;

const conversationProjectionScopeKey = (
  row: ConversationProjectionRawRow
): string => conversationProjectionBoundary(row).scopeKey;

const conversationItemToolPayload = (
  raw: Record<string, unknown>
): Record<string, unknown> => {
  const params = isRecord(raw.params) ? raw.params : {};
  const item = isRecord(params.item) ? params.item : {};
  return item;
};

const conversationItemToolCallId = (
  metadata: Record<string, unknown>,
  toolCall: Record<string, unknown>
): string | null =>
  stringField(metadata, "toolCallId") ??
  stringField(metadata, "callId") ??
  stringField(toolCall, "id");

const conversationItemToolEventIdentity = (
  row: ConversationProjectionRawRow,
  logicalItem: LogicalConversationProjectionItem,
  callId: string | null
): string => {
  if (row.session_id && callId) {
    return `tool-call:${row.session_id}:${callId}`;
  }
  return logicalItem.sourceIdentity;
};

type LinkedToolName = {
  write: ToolDisplayWrite;
  owner: string | null;
  callId: string;
};

// The same call ID may occur in multiple sessions. Resolve each request
// independently, retaining the original order for conflicting names.
const resolveLinkedToolNames = async (
  pool: pg.Pool,
  requests: LinkedToolName[]
) => {
  if (!requests.length) return;
  const result = await pool.query<{
    position: number;
    tool_name: string | null;
  }>(
    `
      select (request.n - 1)::int as position, (
        select metadata ->> 'toolName'
        from conversation_items
        where session_id = request.session_id
          and owner_user_id = request.owner_id
          -- The bounded index key narrows candidates. Always match the full ID.
          and md5(metadata #>> '{toolCall,id}') = md5(request.call_id)
          and metadata #>> '{toolCall,id}' = request.call_id
          and metadata ->> 'toolName' is not null
        order by observed_at asc, source_sequence asc nulls last, id asc
        limit 1
      ) as tool_name
      from unnest($1::uuid[], $2::uuid[], $3::text[]) with ordinality
        as request(session_id, owner_id, call_id, n)
    `,
    [
      requests.map((r) => r.write.session_id),
      requests.map((r) => r.owner),
      requests.map((r) => r.callId)
    ]
  );
  for (const { position, tool_name } of result.rows) {
    if (tool_name !== null) requests[position]!.write.tool_name = tool_name;
  }
};

const conversationItemToolInput = (
  raw: Record<string, unknown>,
  toolCall: Record<string, unknown>
): unknown => {
  if (toolCall.kind === "output") {
    return undefined;
  }
  if (toolCall.input !== undefined) {
    return toolCall.input;
  }
  const item = conversationItemToolPayload(raw);
  if (item.arguments !== undefined) {
    return item.arguments;
  }
  if (item.input !== undefined) {
    return item.input;
  }
  if (raw.arguments !== undefined) {
    return raw.arguments;
  }
  if (raw.input !== undefined) {
    return raw.input;
  }
  if (raw.tool_input !== undefined) {
    return raw.tool_input;
  }
  return raw.toolInput;
};

const conversationItemToolResponse = (
  raw: Record<string, unknown>,
  toolCall: Record<string, unknown>,
  content: string | null,
  options: { allowContentFallback?: boolean } = {}
): unknown => {
  if (toolCall.kind === "call") {
    return undefined;
  }
  if (toolCall.output !== undefined) {
    return toolCall.output;
  }
  const item = conversationItemToolPayload(raw);
  if (item.output !== undefined) {
    return item.output;
  }
  if (item.result !== undefined) {
    return item.result;
  }
  if (item.content !== undefined) {
    return item.content;
  }
  if (raw.tool_response !== undefined) {
    return raw.tool_response;
  }
  return (
    raw.result ??
    raw.toolResponse ??
    (options.allowContentFallback === false ? undefined : content)
  );
};

const localEmbeddingServiceUrl = (): string | null =>
  (
    process.env.EMBEDDING_SERVICE_URL ?? "http://embedding-service:8000"
  ).trim() || null;

type EmbeddingRequestPriority = "interactive" | "background";

const embeddingServiceHeaders = (
  priority: EmbeddingRequestPriority = "interactive"
): Record<string, string> => {
  const token = process.env.EMBEDDING_SERVICE_TOKEN?.trim();
  return {
    ...(token ? { "x-koed-embedding-token": token } : {}),
    "x-koed-embedding-priority": priority
  };
};

const localEmbeddingModel = (): string =>
  resolveSupportedEmbeddingModelConfig(process.env.EMBEDDING_MODEL).key;

const localEmbeddingDimensions = (): number =>
  resolveSupportedEmbeddingModelConfig(process.env.EMBEDDING_MODEL).dimensions;

const localEmbeddingVersion = (): string =>
  resolveSupportedEmbeddingModelConfig(process.env.EMBEDDING_MODEL).key;

const sourceHash = (
  sourceType: EmbeddableSourceType,
  sourceId: string,
  text: string
): string =>
  createHash("sha256")
    .update(`${sourceType}:${sourceId}:${text}`)
    .digest("hex");

const assertCurrentEmbeddingSourceRevision = async (
  client: pg.PoolClient,
  source: {
    sourceType: EmbeddableSourceType;
    sourceId: string;
    sourceHash: string;
    sourceRevision?: string;
  },
  options: { requirePortableRevision?: boolean } = {}
): Promise<void> => {
  if (source.sourceType === "memory_event" || source.sourceType === "message") {
    if (!options.requirePortableRevision) return;
    const current = await client.query<{
      source_hash: string | null;
      updated_at: Date | null;
    }>(
      source.sourceType === "memory_event"
        ? `select source_hash, updated_at from memory_events where id=$1 and invalidated_at is null and personal_deleted_at is null for share`
        : `select source_hash, null::timestamptz as updated_at from messages where id=$1 and invalidated_at is null for share`,
      [source.sourceId]
    );
    const row = current.rows[0];
    const revisionMatches =
      row?.source_hash !== null && row?.source_hash !== undefined
        ? row.source_hash === source.sourceHash
        : Boolean(
            source.sourceRevision &&
            row?.updated_at?.toISOString() === source.sourceRevision
          );
    if (!revisionMatches) {
      throw new Error(
        `${source.sourceType === "memory_event" ? "Memory Event" : "Message"} embedding source changed after embedding work began`
      );
    }
    return;
  }
  if (source.sourceType === "curated_memory") {
    const current = await client.query<{ source_hash: string }>(
      `select encode(digest(
         assertion.id::text || ':curated-memory-embedding-v1:' ||
         extract(epoch from greatest(assertion.updated_at, coalesce(topic.updated_at, assertion.updated_at)))::text,
         'sha256'
       ), 'hex') as source_hash
       from curated_memory_assertions assertion
       left join curated_memory_topics topic on topic.id=assertion.topic_id
       where assertion.id=$1
         and assertion.status='current'
         and assertion.suppressed_at is null
         and (assertion.expires_at is null or assertion.expires_at > now())
         and ${activeCuratedMemoryEvidencePredicate("assertion")}
       for share of assertion`,
      [source.sourceId]
    );
    if (current.rows[0]?.source_hash !== source.sourceHash) {
      throw new Error(
        "Curated Memory embedding source changed after embedding work began"
      );
    }
    return;
  }
  const current = await client.query<{ source_hash: string }>(
    `select encode(digest(
       coalesce(source_hash, id::text)
         || ':lcm-summary-embedding-anchors-v1:'
         || summary_embedding_revision::text,
       'sha256'
     ), 'hex') as source_hash
     from memory_nodes
     where id=$1 and invalidated_at is null and personal_deleted_at is null
     for share`,
    [source.sourceId]
  );
  if (current.rows[0]?.source_hash !== source.sourceHash) {
    throw new Error(
      "Memory Node embedding source changed after embedding work began"
    );
  }
};

const vectorLiteral = (vector: number[]): string => `[${vector.join(",")}]`;

const positiveIntEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const booleanEnv = (name: string, fallback: boolean): boolean => {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) {
    return fallback;
  }
  if (["1", "true", "yes", "on"].includes(value)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(value)) {
    return false;
  }
  return fallback;
};

const deploymentProfile = (): string =>
  process.env.KOED_DEPLOYMENT_PROFILE?.trim().toLowerCase() ?? "";

const managedCloudPlaintextMemoryPayloadsDisabled = (): boolean => {
  const profile = deploymentProfile();
  const releaseStage =
    process.env.KOED_MANAGED_CLOUD_RELEASE_STAGE?.trim().toLowerCase() ?? "";
  if (
    [
      "koed_managed_cloud",
      "koed-managed-cloud",
      "cloud",
      "team_self_hosted",
      "team-self-hosted",
      "private_vps",
      "private-vps"
    ].includes(profile)
  ) {
    return true;
  }
  return (
    ["koed_managed_cloud", "koed-managed-cloud", "cloud"].includes(profile) &&
    ["paid", "production"].includes(releaseStage)
  );
};

const ENCRYPTED_MESSAGE_CONTENT = "[koed encrypted message]";
const ENCRYPTED_MEMORY_EVENT_TEXT = "[koed encrypted memory event]";
const ENCRYPTED_EMBEDDING_SOURCE_TEXT = "[koed encrypted embedding source]";

const encryptedDisplayPayloadMarker = (
  sourceTable: "messages" | "tool_events"
): Record<string, unknown> => ({
  contentEncrypted: true,
  encryptedSourceTable: sourceTable
});

const isEncryptedDisplayPayloadMarker = (
  value: unknown,
  sourceTable: "messages" | "tool_events"
): boolean =>
  isRecord(value) &&
  value.contentEncrypted === true &&
  value.encryptedSourceTable === sourceTable;

const encryptedMemoryNodeJsonMarker = (): Record<string, unknown> => ({
  contentEncrypted: true,
  encryptedSourceTable: "memory_nodes"
});

const isEncryptedMemoryNodeJsonMarker = (value: unknown): boolean =>
  isRecord(value) &&
  value.contentEncrypted === true &&
  value.encryptedSourceTable === "memory_nodes";

const compactJson = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
};

const formatToolEventContent = (
  toolName: string,
  toolInput: unknown,
  toolResponse: unknown
): string =>
  [
    `Tool call: ${toolName}`,
    toolInput === null || toolInput === undefined
      ? null
      : `Input:\n${compactJson(toolInput)}`,
    toolResponse === null || toolResponse === undefined
      ? null
      : `Output:\n${compactJson(toolResponse)}`
  ]
    .filter((part): part is string => typeof part === "string")
    .join("\n\n");

type MemoryEventPayload = MemoryEventRecord["metadata"] & {
  actor?: MemoryActor;
  content?: string;
  contentEncrypted?: boolean;
  metadata?: Record<string, unknown>;
  rawEventType?: string;
  projectId?: string;
};

const redactMemoryEventPayloadForPlaintextStorage = (
  payload: MemoryEventPayload
): MemoryEventPayload => {
  const metadata = payload.metadata ?? {};
  const redacted: MemoryEventPayload = {
    actor: payload.actor,
    rawEventType: payload.rawEventType,
    contentEncrypted: true,
    metadata: {
      projectionVersion: metadata.projectionVersion,
      semanticUnitType: metadata.semanticUnitType,
      semanticSourceActors: metadata.semanticSourceActors,
      semanticBundleSealedReason: metadata.semanticBundleSealedReason,
      includeInEmbedding: metadata.includeInEmbedding,
      includeInLcm: metadata.includeInLcm,
      tokenCount: metadata.tokenCount,
      tokenModel: metadata.tokenModel,
      sourceAdapterVersion: metadata.sourceAdapterVersion,
      sourceChunkIndex: metadata.sourceChunkIndex,
      sourceChunkCount: metadata.sourceChunkCount,
      sourceItemCount: metadata.sourceItemCount,
      rawConversationItemId: metadata.rawConversationItemId,
      rawConversationItemIds: metadata.rawConversationItemIds,
      logicalSourceId: metadata.logicalSourceId,
      logicalSourceIds: metadata.logicalSourceIds,
      semanticItemManifest: metadata.semanticItemManifest,
      externalSessionId: metadata.externalSessionId,
      externalThreadId: metadata.externalThreadId,
      externalTurnId: metadata.externalTurnId
    }
  };
  return redacted;
};

const floatingKinTranscriptText = (
  row: ConversationProjectionRawRow,
  actor: MemoryActor | null
): string => {
  const role =
    actor === "user"
      ? "user"
      : actor === "agent" || actor === "assistant"
        ? "assistant"
        : null;
  const raw = row.raw_json;
  if (!role || !isRecord(raw)) return "";
  if (row.source_kind === "claude-code") {
    if (
      raw.type !== "claude_session_message" ||
      (raw.messageType && raw.messageType !== role) ||
      raw.parentAgentId ||
      raw.parentToolUseId
    )
      return "";
    const block = raw.contentBlock;
    return typeof block === "string"
      ? block.trim()
      : isRecord(block) &&
          block.type === "text" &&
          typeof block.text === "string"
        ? block.text.trim()
        : "";
  }
  if (row.source_kind !== "codex" || !isRecord(raw.payload)) return "";
  const payload = raw.payload;
  if (raw.type === "event_msg") {
    const matchesRole =
      role === "user"
        ? payload.type === "user_message"
        : payload.type === "agent_message" ||
          payload.type === "assistant_message";
    return matchesRole && typeof payload.message === "string"
      ? payload.message.trim()
      : "";
  }
  if (
    raw.type !== "response_item" ||
    payload.type !== "message" ||
    payload.role !== role ||
    !Array.isArray(payload.content)
  )
    return "";
  return payload.content
    .flatMap((block) =>
      isRecord(block) &&
      block.type === (role === "user" ? "input_text" : "output_text") &&
      typeof block.text === "string"
        ? [block.text]
        : []
    )
    .join("\n")
    .trim();
};

type FloatingKinRawRow = ConversationProjectionRawRow & {
  turn_closed: boolean;
  observed_at: Date;
  has_sealed_projection: boolean;
  evidence_turn: string;
  evidence_project: string;
};
type FloatingKinSealedRow = {
  id: string;
  session_id: string;
  source_event_time: Date;
  payload: MemoryEventPayload;
  matching_raw_count: number;
};
const floatingKinEvidenceTextLimit = 8192;
type FloatingKinPreviewSide = "request" | "reply";
const boundedFloatingKinPreviewText = (text: string | null) =>
  text
    ?.trim()
    .slice(0, floatingKinPreviewTextLimit)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd() || null;
const isOversizedClaudeInitiatingBlock = (
  row: FloatingKinRawRow,
  actor: MemoryActor | null,
  content: string
) =>
  row.source_kind === "claude-code" &&
  actor === "user" &&
  row.external_turn_id &&
  row.external_item_id?.startsWith(`main:${row.external_turn_id}:`) &&
  content.length > floatingKinEvidenceTextLimit;

const sameFloatingKinTurn = (a: FloatingKinRawRow, b: FloatingKinRawRow) =>
  a.evidence_turn === b.evidence_turn &&
  a.evidence_project === b.evidence_project &&
  a.external_thread_id === b.external_thread_id &&
  a.source_kind === b.source_kind &&
  a.source_adapter_version === b.source_adapter_version;

const completeClaudeWatcherMessage = (
  blocks: FloatingKinRawRow[],
  first: FloatingKinRawRow,
  uuid: string
): boolean => {
  const sequence = first.source_sequence;
  if (sequence == null || sequence % 1000 !== 0) return false;
  return (
    blocks.every((block) => {
      const index = (block.source_sequence ?? -1) - sequence;
      const raw = block.raw_json;
      return (
        index >= 0 &&
        index < blocks.length &&
        block.external_item_id === `main:${uuid}:${index}` &&
        sameFloatingKinTurn(block, first) &&
        !block.turn_closed &&
        block.event_time?.getTime() === first.event_time?.getTime() &&
        block.metadata?.sourceComponentId === "main" &&
        block.metadata?.sourceMessageBlockCount === blocks.length &&
        isRecord(raw) &&
        raw.type === "claude_session_message" &&
        raw.messageType === "user" &&
        raw.messageUuid === uuid &&
        !raw.parentAgentId &&
        !raw.parentToolUseId
      );
    }) &&
    new Set(blocks.map((block) => block.external_item_id)).size ===
      blocks.length
  );
};

const completeClaudeInitiatingMessage = (
  rows: FloatingKinRawRow[],
  initiating: FloatingKinRawRow
): boolean => {
  const uuid = initiating.external_turn_id;
  const time = initiating.event_time?.getTime();
  if (!uuid || !time) return false;
  const prefix = `main:${uuid}:`;
  if (!initiating.external_item_id?.startsWith(prefix)) return false;
  const blocks = rows.filter((row) => row.external_item_id?.startsWith(prefix));
  const first = blocks.find((row) => row.external_item_id === `${prefix}0`);
  const raw = first?.raw_json;
  if (!first || first.source_sequence == null || !isRecord(raw)) return false;
  if (!isRecord(raw.sourceRecord))
    return completeClaudeWatcherMessage(blocks, first, uuid);
  const record = raw.sourceRecord;
  if (
    record.uuid !== uuid ||
    record.type !== "user" ||
    !isRecord(record.message) ||
    record.message.role !== "user"
  )
    return false;
  if (
    record.isSidechain ||
    record.agentId ||
    record.parentAgentId ||
    (isRecord(record.origin) && record.origin.kind === "task-notification")
  )
    return false;
  const content = Array.isArray(record.message.content)
    ? record.message.content
    : [record.message.content];
  return (
    content.length === blocks.length &&
    content.every((value, index) => {
      const block = blocks.find(
        (row) => row.external_item_id === `${prefix}${index}`
      );
      const item = block?.raw_json;
      return (
        block &&
        sameFloatingKinTurn(block, initiating) &&
        !block.turn_closed &&
        block.event_time?.getTime() === time &&
        block.source_sequence === first.source_sequence! + index &&
        isRecord(item) &&
        item.type === "claude_session_message" &&
        (index === 0 || item.sourceRecordReference === uuid) &&
        isDeepStrictEqual(item.contentBlock, value)
      );
    })
  );
};

const floatingKinSealedMessageText = (
  payload: MemoryEventPayload | null,
  sourceEventTime: Date,
  raw?: FloatingKinRawRow
): { text: string; occurredAt: string } | null => {
  if (
    !payload ||
    typeof payload.content !== "string" ||
    classifyApprovalActivity({ metadata: payload.metadata })
  )
    return null;
  const manifest = payload.metadata?.semanticItemManifest;
  if (!Array.isArray(manifest)) return null;
  const rawTime = raw?.event_time?.toISOString();
  const entries = raw
    ? manifest.filter(
        (item) =>
          isRecord(item) &&
          Array.isArray(item.sourceIds) &&
          item.sourceIds.includes(raw.id)
      )
    : manifest;
  if (raw) {
    const item: unknown = entries[0];
    if (
      entries.length !== 1 ||
      !isRecord(item) ||
      !Array.isArray(item.sourceIds) ||
      item.sourceIds.length !== 1 ||
      item.itemSplitCount !== undefined ||
      item.sourceSequence !== raw.source_sequence ||
      !rawTime ||
      item.sourceEventTime !== rawTime ||
      item.actor !== actorFromConversationItem(raw)
    )
      return null;
  }
  let latestTime = sourceEventTime.getTime();
  const text = entries
    .flatMap((item) => {
      if (
        !isRecord(item) ||
        item.includeInLcm !== true ||
        !(
          (item.actor === "user" && item.kind === "user_message") ||
          ((item.actor === "agent" || item.actor === "assistant") &&
            (item.kind === "agent_message" || item.kind === "final_message"))
        )
      )
        return [];
      const { offsetStart, offsetEnd } = item;
      if (
        typeof offsetStart !== "number" ||
        !Number.isSafeInteger(offsetStart) ||
        offsetStart < 0 ||
        typeof offsetEnd !== "number" ||
        !Number.isSafeInteger(offsetEnd) ||
        offsetEnd <= offsetStart ||
        offsetEnd > payload.content!.length
      )
        return [];
      const text = payload.content!.slice(offsetStart, offsetEnd).trim();
      if (!text) return [];
      if (typeof item.sourceEventTime === "string") {
        const time = Date.parse(item.sourceEventTime);
        if (time > latestTime && time <= Date.now()) latestTime = time;
      }
      return [text];
    })
    .join("\n\n");
  return text
    ? { text, occurredAt: rawTime ?? new Date(latestTime).toISOString() }
    : null;
};

const memoryEventEmbeddingContent = (
  payload: MemoryEventPayload | null | undefined
): string | null => {
  if (!payload) {
    return null;
  }
  const metadata = payload.metadata ?? {};
  if (metadata.includeInEmbedding === false) {
    return null;
  }
  const embeddingContent = metadata.embeddingContent;
  if (typeof embeddingContent === "string" && embeddingContent.trim()) {
    return embeddingContent;
  }
  return typeof payload.content === "string" && payload.content.trim()
    ? payload.content
    : null;
};

const memoryEventLcmContent = (
  payload: MemoryEventPayload | null | undefined
): string | null => {
  if (!payload) {
    return null;
  }
  const metadata = payload.metadata ?? {};
  if (metadata.includeInLcm === false) {
    return null;
  }
  const lcmContent = metadata.lcmContent;
  if (typeof lcmContent === "string" && lcmContent.trim()) {
    return lcmContent;
  }
  return typeof payload.content === "string" && payload.content.trim()
    ? payload.content
    : null;
};

type HydratableMemoryNodeRow = {
  id: string;
  owner_user_id: string | null;
  summary_text?: string;
  body_text?: string | null;
  source_items_json?: unknown;
  summary_structured_json?: unknown;
};

const encryptedMemoryNodeColumns = (
  row: HydratableMemoryNodeRow
): Set<
  "summary_text" | "body_text" | "source_items_json" | "summary_structured_json"
> => {
  const columns = new Set<
    | "summary_text"
    | "body_text"
    | "source_items_json"
    | "summary_structured_json"
  >();
  if (row.summary_text === ENCRYPTED_MEMORY_NODE_TEXT) {
    columns.add("summary_text");
  }
  if (row.body_text === ENCRYPTED_MEMORY_NODE_TEXT) {
    columns.add("body_text");
  }
  if (isEncryptedMemoryNodeJsonMarker(row.source_items_json)) {
    columns.add("source_items_json");
  }
  if (isEncryptedMemoryNodeJsonMarker(row.summary_structured_json)) {
    columns.add("summary_structured_json");
  }
  return columns;
};

const hydrateMemoryNodeRow = async <T extends HydratableMemoryNodeRow>(
  pool: pg.Pool | pg.PoolClient,
  provider: EnvelopeEncryptionProvider | undefined,
  row: T
): Promise<T> => {
  const columns = encryptedMemoryNodeColumns(row);
  if (columns.size === 0) {
    return row;
  }
  if (!provider) {
    throw new Error(
      "Envelope encryption provider is required to expand encrypted Memory Nodes"
    );
  }

  const hydrated: HydratableMemoryNodeRow = { ...row };
  for (const column of columns) {
    const plaintext = await decryptAuthorizedEncryptedFieldPayload(
      pool,
      provider,
      {
        ownerUserId: row.owner_user_id,
        sourceTable: "memory_nodes",
        sourceId: row.id,
        sourceColumn: column
      }
    );
    if (plaintext === null) {
      throw new Error(`Encrypted Memory Node source is missing ${column}`);
    }
    if (column === "summary_text" || column === "body_text") {
      if (typeof plaintext !== "string") {
        throw new Error(`Encrypted Memory Node ${column} is invalid`);
      }
      hydrated[column] = plaintext;
    } else {
      hydrated[column] = plaintext;
    }
  }
  return hydrated as T;
};

const hydrateMemoryNodeRows = async <T extends HydratableMemoryNodeRow>(
  pool: pg.Pool | pg.PoolClient,
  provider: EnvelopeEncryptionProvider | undefined,
  rows: T[]
): Promise<T[]> => {
  const hydrated: T[] = [];
  for (const row of rows) {
    hydrated.push(await hydrateMemoryNodeRow(pool, provider, row));
  }
  return hydrated;
};

const persistEncryptedMemoryNodeField = async (
  client: pg.Pool | pg.PoolClient,
  provider: EnvelopeEncryptionProvider,
  input: {
    ownerUserId: string;
    visibility: Visibility;
    nodeId: string;
    sourceColumn:
      | "summary_text"
      | "body_text"
      | "source_items_json"
      | "summary_structured_json";
    plaintext: unknown;
  }
): Promise<void> => {
  await upsertEncryptedFieldPayloadWithClient(
    client,
    { userId: input.ownerUserId },
    provider,
    {
      sourceTable: "memory_nodes",
      sourceId: input.nodeId,
      sourceColumn: input.sourceColumn,
      plaintext: input.plaintext,
      visibility: input.visibility,
      rowFamily: "memory_node",
      scope: {
        tenantId: input.ownerUserId,
        objectClass: "memory_node"
      },
      aad: {
        nodeId: input.nodeId
      }
    }
  );
};

const persistEncryptedMemoryNodeFields = async (
  client: pg.Pool | pg.PoolClient,
  provider: EnvelopeEncryptionProvider,
  input: {
    ownerUserId: string;
    visibility: Visibility;
    nodeId: string;
    summaryText?: string;
    bodyText?: string | null;
    sourceItems?: unknown;
    summaryStructuredJson?: unknown;
  }
): Promise<void> => {
  if (input.summaryText !== undefined) {
    await persistEncryptedMemoryNodeField(client, provider, {
      ownerUserId: input.ownerUserId,
      visibility: input.visibility,
      nodeId: input.nodeId,
      sourceColumn: "summary_text",
      plaintext: input.summaryText
    });
  }
  if (input.bodyText !== undefined && input.bodyText !== null) {
    await persistEncryptedMemoryNodeField(client, provider, {
      ownerUserId: input.ownerUserId,
      visibility: input.visibility,
      nodeId: input.nodeId,
      sourceColumn: "body_text",
      plaintext: input.bodyText
    });
  }
  if (input.sourceItems !== undefined) {
    await persistEncryptedMemoryNodeField(client, provider, {
      ownerUserId: input.ownerUserId,
      visibility: input.visibility,
      nodeId: input.nodeId,
      sourceColumn: "source_items_json",
      plaintext: input.sourceItems
    });
  }
  if (
    input.summaryStructuredJson !== undefined &&
    input.summaryStructuredJson !== null
  ) {
    await persistEncryptedMemoryNodeField(client, provider, {
      ownerUserId: input.ownerUserId,
      visibility: input.visibility,
      nodeId: input.nodeId,
      sourceColumn: "summary_structured_json",
      plaintext: input.summaryStructuredJson
    });
  }
};

export const lcmSummaryEmbeddingText = (
  summaryText: string,
  structuredSummary: unknown,
  options: { pending: boolean }
): string => {
  const parsed = structuredLcmSummarySchema.safeParse(structuredSummary);
  if (!parsed.success) {
    if (options.pending) {
      return summaryText;
    }
    throw new Error(
      "Completed LCM summary is incompatible with the anchor-aware structured summary contract"
    );
  }
  if (parsed.data.lexical_anchors.length === 0) {
    return summaryText;
  }
  return `${summaryText}\n\nLexical anchors:\n${parsed.data.lexical_anchors
    .map((anchor) => `- ${anchor}`)
    .join("\n")}`;
};

export const isAnchorAwareLcmSummary = (value: unknown): boolean =>
  structuredLcmSummarySchema.safeParse(value).success;

const decryptAuthorizedMemoryEventPayload = async (
  pool: pg.Pool,
  provider: EnvelopeEncryptionProvider | undefined,
  input: {
    ownerUserId: string | null;
    memoryEventId: string;
  }
): Promise<MemoryEventPayload | null> => {
  const parsed = await decryptAuthorizedEncryptedFieldPayload(pool, provider, {
    ownerUserId: input.ownerUserId,
    sourceTable: "memory_events",
    sourceId: input.memoryEventId,
    sourceColumn: "payload"
  });
  return isRecord(parsed) ? (parsed as MemoryEventPayload) : null;
};

const nonNegativeFloatEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseFloat(process.env[name] ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const embeddingQueryInstruction = (): string =>
  process.env.EMBEDDING_QUERY_INSTRUCTION?.trim() ||
  DEFAULT_EMBEDDING_QUERY_INSTRUCTION;

const embeddingQueryInstructionEnabled = (): boolean =>
  localEmbeddingVersion().startsWith("qwen3-") &&
  booleanEnv("EMBEDDING_QUERY_INSTRUCTION_ENABLED", true);

const formatEmbeddingQuery = (query: string): string =>
  formatEmbeddingRetrievalQuery(query, {
    instruction: embeddingQueryInstruction(),
    enabled: embeddingQueryInstructionEnabled()
  });

const DEFAULT_MEMORY_EVENT_MAX_TOKENS = 2_048;
const DEFAULT_EMBEDDING_MAX_TOKENS = 4_096;
const DEFAULT_MEMORY_AGENT_TURN_STALE_MS = 15 * 60_000;
const QWEN_OPERATIONAL_MAX_TOKENS = 32_768;

const positiveIntEnvCapped = (
  name: string,
  fallback: number,
  max: number
): number => Math.min(positiveIntEnv(name, fallback), max);

const nonNegativeIntEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const lcmLeafEventThreshold = (): number =>
  positiveIntEnv("MEMORY_LCM_LEAF_EVENT_THRESHOLD", 100);

const lcmLeafTokenThreshold = (): number =>
  positiveIntEnvCapped(
    "MEMORY_LCM_LEAF_TOKEN_THRESHOLD",
    QWEN_OPERATIONAL_MAX_TOKENS,
    QWEN_OPERATIONAL_MAX_TOKENS
  );

const lcmFreshEventTail = (): number =>
  nonNegativeIntEnv("MEMORY_LCM_FRESH_EVENT_TAIL", 10);

const lcmCompactionMaxEvents = (): number =>
  positiveIntEnvCapped("MEMORY_LCM_COMPACTION_MAX_EVENTS", 1_000, 10_000);

const lcmDepthOneFanout = (): number =>
  positiveIntEnv("MEMORY_LCM_DEPTH1_FANOUT", 20);

const lcmSummaryModel = (): string =>
  process.env.MEMORY_LCM_SUMMARY_MODEL ?? "gpt-5.6-luna";

const normalizeForLcmSummary = (text: string): string =>
  text.replace(/\s+/g, " ").trim();

const lcmSourceItemsText = (items: LcmSourceItem[]): string =>
  items
    .map((item) => {
      const anchor =
        item.kind === "lcm_child"
          ? `child:${item.nodeId ?? "unknown"}`
          : `${item.sourceTable ?? "source"}:${item.sourceId ?? "unknown"}`;
      const turn = item.turnId ? ` turn:${item.turnId}` : "";
      const actor = item.actor ? ` ${item.actor}` : "";
      return `- [${item.kind} ${anchor}${turn}]${actor}: ${normalizeForLcmSummary(
        item.text ?? ""
      )}`;
    })
    .join("\n");

const leafSummaryText = (items: LcmSourceItem[]): string =>
  [
    "LCM depth 0 leaf summary",
    `Source items: ${items.length}`,
    "",
    "Exact ordered source outline:",
    lcmSourceItemsText(items)
  ].join("\n");

const rollupSummaryText = (
  children: Array<{ id: string; depth: number; summary_text: string }>
): string =>
  [
    "LCM depth 1 rollup summary",
    `Source LCM nodes: ${children.length}`,
    "",
    "Child summaries:",
    ...children.map(
      (child, index) =>
        `- [${index + 1}. node:${child.id} depth:${child.depth}] ${normalizeForLcmSummary(
          child.summary_text
        )}`
    )
  ].join("\n");

const sourceItemsTokenEstimate = (
  items: LcmSourceItem[],
  model = lcmSummaryModel()
): number =>
  items.reduce(
    (sum, item) => sum + estimateTokens(item.text ?? "", { model }),
    0
  );

const lcmSessionKeyForEvent = (event: {
  id: string;
  session_id: string | null;
}): string => event.session_id ?? "sessionless";

const lcmSourcePayloadForEvent = (event: {
  id: string;
  session_id: string | null;
  payload: Record<string, unknown>;
}): Record<string, unknown> => {
  const payload = { ...event.payload };
  delete payload.content;
  return {
    ...payload,
    lcmSessionKey: lcmSessionKeyForEvent(event),
    sessionId: event.session_id
  };
};

const lcmSessionKeyForSourceItem = (item: LcmSourceItem): string | null => {
  const payload =
    item.payload && typeof item.payload === "object"
      ? (item.payload as { lcmSessionKey?: unknown })
      : null;
  return typeof payload?.lcmSessionKey === "string"
    ? payload.lcmSessionKey
    : null;
};

const normalizeSessionTitle = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, 120) : null;
};

export const deriveProvisionalSessionTitle = (
  actor: MemoryActor,
  content: string,
  metadata: Record<string, unknown> | undefined
): string | null => {
  if (actor !== "user") {
    return null;
  }
  // Strip AI Client context before presentation shortens the text, so a long
  // injected block can't crowd out the User's words. Keep line breaks: the
  // Codex request parser looks for its "My request for Codex:" heading line.
  const presented = presentMemoryText(stripHarnessBlocks(content), {
    project_name: getStringField(metadata ?? {}, "projectName"),
    project_path: getStringField(metadata ?? {}, "projectPath")
  });
  if (
    !presented ||
    presented === "Captured memory." ||
    /^Development activity captured in\b/.test(presented)
  ) {
    return null;
  }
  const cleaned = stripHarnessMarkup(presented)
    .replace(/<image\b[\s\S]*?<\/image>/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*#+\s*/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:can|could|would)\s+you\s+(?:please\s+)?/i, "")
    .replace(/^please\s+/i, "")
    .replace(/^help\s+(?:me|us)\s+/i, "")
    .trim();
  if (cleaned.length < 8 || looksLikeToolPayloadText(cleaned)) {
    return null;
  }
  const firstClause =
    cleaned.match(/^(.{12,90}?)(?:[.!?\n]|$)/)?.[1]?.trim() ?? cleaned;
  return normalizeSessionTitle(firstClause);
};

const applyProvisionalCapturedSessionTitle = async (
  pool: pg.Pool,
  input: {
    ownerUserId: string;
    sessionId: string | null;
    actor: MemoryActor;
    content: string;
    metadata?: Record<string, unknown>;
  }
): Promise<void> => {
  if (!input.sessionId) {
    return;
  }
  const title = deriveProvisionalSessionTitle(
    input.actor,
    input.content,
    input.metadata
  );
  if (!title) {
    return;
  }
  await pool.query(
    `
      update sessions
      set
        metadata = metadata || jsonb_build_object(
          'threadName', $3::text,
          'threadNameSource', 'provisional',
          'threadNameGeneratedAt', now()
        ),
        updated_at = now()
      where id = $2
        and owner_user_id = $1
        and visibility = 'personal'
        and invalidated_at is null
        and coalesce(metadata ->> 'sourceTransport', '') <> 'replicated_transcript'
        and coalesce(metadata ->> 'threadNameSource', '') <> 'manual'
        and (
          metadata ->> 'threadName' is null
          or btrim(metadata ->> 'threadName') = ''
          or metadata ->> 'threadName' = coalesce(external_session_id, '')
          or metadata ->> 'threadName' = id::text
        )
    `,
    [input.ownerUserId, input.sessionId, title]
  );
};

const lcmSourceItemSessionId = (item: LcmSourceItem): string | null => {
  const payload =
    item.payload && typeof item.payload === "object"
      ? (item.payload as { sessionId?: unknown })
      : null;
  return typeof payload?.sessionId === "string" && payload.sessionId
    ? payload.sessionId
    : null;
};

const singleSessionIdForLcmTitle = (
  kind: "leaf" | "rollup",
  sourceItems: LcmSourceItem[]
): string | null => {
  if (kind !== "leaf") {
    return null;
  }
  const sessionIds = new Set(
    sourceItems
      .map(lcmSourceItemSessionId)
      .filter((sessionId): sessionId is string => Boolean(sessionId))
  );
  return sessionIds.size === 1 ? [...sessionIds][0]! : null;
};

const lcmSessionKeyForNodeRow = (row: {
  id: string;
  source_items_json: LcmSourceItem[];
}): string => {
  const sourceItems = Array.isArray(row.source_items_json)
    ? row.source_items_json
    : [];
  const keys = new Set(
    sourceItems
      .map((item) => lcmSessionKeyForSourceItem(item))
      .filter((key): key is string => Boolean(key))
  );
  return keys.size === 1 ? [...keys][0]! : `node:${row.id}`;
};

const groupByLcmSessionKey = <
  T extends { id: string; session_id: string | null }
>(
  rows: T[]
): T[][] => {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = lcmSessionKeyForEvent(row);
    const group = groups.get(key);
    if (group) {
      group.push(row);
    } else {
      groups.set(key, [row]);
    }
  }
  return [...groups.values()];
};

const defaultRetrievalMetadata = (
  overrides: Partial<RetrievalMetadata> = {}
): RetrievalMetadata => ({
  retrievalMode: "embedding_unavailable",
  vectorHitsCount: 0,
  textHitsCount: 0,
  embeddingModel: null,
  embeddingDimensions: null,
  semanticRetrievalComplete: false,
  ...overrides
});

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const canonicalProjectId = (input: {
  metadata?: Record<string, unknown> | null;
  sessionId?: string | null;
  sessionProjectId?: string | null;
  sessionCwd?: string | null;
  fallback?: string;
}): string => {
  const explicit = stringField(input.metadata ?? {}, "projectId");
  if (
    explicit &&
    !(input.sessionId && explicit === input.sessionId) &&
    !(explicit === "conversation-projection" && input.sessionCwd)
  ) {
    return explicit;
  }
  if (input.sessionProjectId) {
    return input.sessionProjectId;
  }
  if (input.sessionCwd) {
    return input.sessionCwd;
  }
  return input.fallback ?? "conversation-projection";
};

const canonicalProjectMetadata = (input: {
  metadata?: Record<string, unknown> | null;
  sessionMetadata?: Record<string, unknown> | null;
  sessionId?: string | null;
  sessionProjectId?: string | null;
  sessionCwd?: string | null;
}): Record<string, unknown> => {
  const sessionMetadata = input.sessionMetadata ?? {};
  const metadata = input.metadata ?? {};
  const projectId = canonicalProjectId(input);
  const projectName =
    stringField(metadata, "projectName") ??
    stringField(sessionMetadata, "projectName") ??
    input.sessionProjectId ??
    input.sessionCwd;
  const projectPath =
    stringField(metadata, "projectPath") ??
    stringField(sessionMetadata, "projectPath") ??
    input.sessionCwd;
  return {
    ...sessionMetadata,
    ...metadata,
    projectId,
    ...(projectName ? { projectName } : {}),
    ...(projectPath ? { projectPath } : {})
  };
};

const rawConversationItemIdsFromMetadata = (
  metadata: Record<string, unknown> | undefined
): string[] => {
  const values = [
    metadata?.rawConversationItemId,
    metadata?.rawConversationItemIds
  ];
  const ids = new Set<string>();
  for (const value of values) {
    const candidates = Array.isArray(value) ? value : value ? [value] : [];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && uuidPattern.test(candidate)) {
        ids.add(candidate);
      }
    }
  }
  return [...ids];
};

// Both paths bind the same authority checks. Historical inserts use the
// event statement's owner/session parameters and its RETURNING rows.
const writableEventSessionSql = (historical: boolean) => `
  select s.id from sessions s
  where s.id = ${historical ? "e.session_id" : "$2"}
    and s.invalidated_at is null and s.personal_deleted_at is null
    and s.visibility = 'personal'
    and s.owner_user_id = ${historical ? "e.owner_user_id" : "$1"}
    and coalesce((s.metadata->>'syncReplica')::boolean, false) = false
`;

const eventSourceInsertSql = (historical: boolean) => `
  insert into memory_event_sources (
    memory_event_id, conversation_item_id, source_order, source_role
  )
  select me.id, ci.id, ${historical ? "0" : "$3::integer"} + requested.position::integer - 1,
    ${historical ? "$1" : "$4"}
  from ${historical ? "inserted me join requested_events e using (idempotency_key)" : "memory_events me"}
  cross join unnest(${historical ? "e.source_ids" : "$2"}::uuid[]) with ordinality as requested(id, position)
  join conversation_items ci on ci.id = requested.id
  where ${historical ? "" : "me.id = $1 and"} ci.visibility = me.visibility
    and ci.owner_user_id = me.owner_user_id
  on conflict do nothing
`;

type EventWriteInput = Parameters<
  MemorySourceRepository["createMemoryEvent"]
>[1];

// Both writers derive their parameters and insert columns from this order.
const eventFields = [
  ["actor_user_id", "uuid"],
  ["owner_user_id", "uuid"],
  ["visibility", "visibility_scope"],
  ["event_type", "memory_event_type"],
  ["source_runtime", "source_runtime"],
  ["capture_method", "capture_method"],
  ["session_id", "uuid"],
  ["turn_id", "uuid"],
  ["idempotency_key", "text"],
  ["source_hash", "text"],
  ["payload", "jsonb"],
  ["token_count", "integer"],
  ["seal_reason", "text"],
  ["captured_at", "timestamptz"],
  ["source_event_time", "timestamptz"],
  ["source_sequence", "bigint"],
  ["include_in_embedding", "boolean"],
  ["include_in_lcm", "boolean"],
  ["projection_policy_key", "text"],
  ["projection_policy_revision", "bigint"],
  ["projection_algorithm_version", "text"],
  ["token_counter", "text"]
] as const;
const eventColumns = eventFields.map(([name]) => name).join(", ");
type EventField = (typeof eventFields)[number][0];
const eventParameter = (name: EventField) =>
  `$${eventFields.findIndex(([field]) => field === name) + 1}`;
const eventValueSql = (name: string, type: string, parameter: number) => {
  const value = `$${parameter}::${type}`;
  return name === "captured_at" ? `coalesce(${value}, now())` : value;
};
const eventValuesSql = eventFields
  .map(([name, type], index) => eventValueSql(name, type, index + 1))
  .join(", ");
const requestFields = [...eventFields, ["source_ids", "uuid[]"]] as const;

const historicalEventSql = (size: number) => {
  // Parameter one is the shared evidence role.
  const rows = Array.from({ length: size }, (_, i) => {
    const fields = requestFields.map(([name, type], j) =>
      eventValueSql(name, type, i * requestFields.length + j + 2)
    );
    return `(${fields.join(", ")})`;
  });
  return `with requested_events(${eventColumns}, source_ids) as materialized (values ${rows.join(",")}),
    inserted as (
      insert into memory_events (${eventColumns})
      select ${eventColumns} from requested_events e
      where e.session_id is null or exists (${writableEventSessionSql(true)})
      on conflict do nothing
      returning id,owner_user_id,visibility,event_type,session_id,turn_id,
        token_count,seal_reason,created_at,idempotency_key
    ), linked as (${eventSourceInsertSql(true)})
    select * from inserted`;
};

const writeProjectionOutbox = async (
  pool: pg.Pool,
  ownerUserId: string,
  scopes: ConversationProjectionResult["memoryEventScopes"]
) => {
  await pool.query(
    `insert into conversation_projection_processing_outbox (
      event_id, owner_user_id, visibility, work_class,
      include_in_embedding, include_in_lcm, source_event_time
    )
    select "eventId", $1, visibility, "workClass", "includeInEmbedding",
      "includeInLcm", "sourceEventTime"
    from jsonb_to_recordset($2::jsonb) as work(
      "eventId" uuid, visibility visibility_scope, "workClass" text,
      "includeInEmbedding" boolean, "includeInLcm" boolean,
      "sourceEventTime" timestamptz
    )
    on conflict (event_id) do nothing`,
    [ownerUserId, JSON.stringify(scopes)]
  );
};

const linkMemoryEventSources = async (
  pool: pg.Pool,
  memoryEventId: string,
  conversationItemIds: string[],
  sourceRole = DERIVED_SOURCE_ROLE,
  sourceOrderOffset = 0
): Promise<void> => {
  if (conversationItemIds.length === 0) return;
  await pool.query(eventSourceInsertSql(false), [
    memoryEventId,
    conversationItemIds,
    sourceOrderOffset,
    sourceRole
  ]);
};

const scheduleSemanticMemoryRebuilds = async (
  pool: pg.Pool,
  input: {
    ownerUserId: string;
    memoryEventIds: string[];
  }
): Promise<void> => {
  const memoryEventIds = uniqueOrderedStrings(input.memoryEventIds);
  if (memoryEventIds.length === 0) {
    return;
  }
  const debounceMs = semanticMemoryRebuildDebounceMs();
  await pool.query(
    `
      with requested as (
        select
          me.id as memory_event_id,
          me.owner_user_id,
          me.visibility,
          now() + ($3::int * interval '1 millisecond') as scheduled_after
        from memory_events me
        where me.id = any($2::uuid[])
          and me.visibility = 'personal'
          and me.owner_user_id = $1
      ),
      updated as (
        update semantic_memory_rebuild_jobs job
        set
          scheduled_after = greatest(job.scheduled_after, requested.scheduled_after),
          status = case
            when job.status = 'processing' then job.status
            else 'pending'
          end,
          processing_started_at = case
            when job.status = 'processing' then job.processing_started_at
            else null
          end,
          processing_lease_until = case
            when job.status = 'processing' then job.processing_lease_until
            else null
          end,
          last_error_message = null,
          updated_at = now()
        from requested
        where job.memory_event_id = requested.memory_event_id
          and job.status in ('pending', 'processing')
        returning job.memory_event_id
      )
      insert into semantic_memory_rebuild_jobs (
        owner_user_id,
        visibility,
        memory_event_id,
        scheduled_after
      )
      select
        requested.owner_user_id,
        requested.visibility,
        requested.memory_event_id,
        requested.scheduled_after
      from requested
      where not exists (
        select 1
        from updated
        where updated.memory_event_id = requested.memory_event_id
      )
        and not exists (
          select 1
          from semantic_memory_rebuild_jobs existing
          where existing.memory_event_id = requested.memory_event_id
            and existing.status in ('pending', 'processing')
        )
    `,
    [input.ownerUserId, memoryEventIds, debounceMs]
  );
};

const sourceMemoryEventType = (row: {
  event_type: MemoryEventType;
  payload: { rawEventType?: string };
}): ConversationSemanticUnitType | null => {
  const rawEventType = row.payload.rawEventType;
  if (rawEventType === "user_turn" || rawEventType === "agent_turn") {
    return rawEventType;
  }
  return null;
};

const rebuiltSemanticMemoryEventsFromSources = async (
  pool: pg.Pool,
  provider: EnvelopeEncryptionProvider | undefined,
  input: {
    actorUserId: string;
    memoryEventId: string;
    createMemoryEvent(
      actor: { userId: string },
      input: Parameters<MemoryEngineRepository["createMemoryEvent"]>[1]
    ): Promise<MemoryEventRecord>;
  }
): Promise<
  Array<{
    eventId: string;
    visibility: Visibility;
    includeInEmbedding: boolean;
    includeInLcm: boolean;
  }>
> => {
  const sourceEvent = await pool.query<{
    id: string;
    owner_user_id: string | null;
    visibility: Visibility;
    event_type: MemoryEventType;
    session_id: string | null;
    turn_id: string | null;
    seal_reason: string | null;
    payload: {
      actor?: MemoryActor;
      metadata?: Record<string, unknown>;
      rawEventType?: string;
      projectId?: string;
    };
  }>(
    `
      select
        id, owner_user_id, visibility, event_type, session_id, turn_id,
        seal_reason, payload
      from memory_events
      where id = $2
        and visibility = 'personal'
        and owner_user_id = $1
      limit 1
    `,
    [input.actorUserId, input.memoryEventId]
  );
  const oldEvent = sourceEvent.rows[0];
  if (!oldEvent) {
    return [];
  }
  const unitType = sourceMemoryEventType(oldEvent);
  if (!unitType) {
    return [];
  }

  const sourceRows = await pool.query<ConversationProjectionRawRow>(
    `
      with ordered_sources as (
        select
          mes.source_order,
          'conversation_items'::text as projection_source_table,
          ci.id, ci.owner_user_id, ci.visibility, ci.session_id,
          ci.turn_id, ci.source_kind, ci.source_adapter_version,
          ci.source_transport, ci.external_session_id, ci.external_thread_id,
          ci.external_turn_id, ci.external_item_id, ci.source_record_type,
          ci.source_event_type, ci.source_sequence,
          ci.event_time, ci.raw_json, ci.raw_text, ci.logical_source_id,
          ci.transport_chunk_index, ci.transport_chunk_count,
          ci.transport_chunk_text, ci.transport_chunk_encoding,
          ci.source_hash, ci.canonical_item_key, ci.canonical_source_priority,
          ci.projection_policy_revision, ci.idempotency_key,
          ci.projection_work_class, ci.metadata, ci.observed_at,
          coalesce(
            s.project_override_id,
            s.automatic_project_id,
            s.metadata ->> 'projectId',
            s.cwd
          ) as session_project_id,
          s.cwd as session_cwd,
          s.metadata as session_metadata,
          row_number() over (partition by ci.id order by mes.source_order asc) as source_rank
        from memory_event_sources mes
        join conversation_items ci on ci.id = mes.conversation_item_id
        left join sessions s on s.id = ci.session_id
        where mes.memory_event_id = $2
          and mes.source_role = $3
          and ci.visibility = 'personal'
          and ci.owner_user_id = $1
          and ci.memory_excluded_at is null
      )
      select
        projection_source_table,
        id, owner_user_id, visibility, session_id, turn_id, source_kind,
        source_adapter_version, source_transport, external_session_id,
        external_thread_id, external_turn_id, external_item_id,
        source_record_type, source_event_type, source_sequence,
        event_time, raw_json, raw_text, logical_source_id,
        transport_chunk_index, transport_chunk_count, transport_chunk_text,
        transport_chunk_encoding, source_hash, canonical_item_key,
        canonical_source_priority, projection_policy_revision,
        idempotency_key, projection_work_class, metadata,
        observed_at, session_project_id, session_cwd, session_metadata
      from ordered_sources
      where source_rank = 1
      order by source_order asc, source_sequence asc nulls last, observed_at asc, id asc
    `,
    [input.actorUserId, input.memoryEventId, DERIVED_SOURCE_ROLE]
  );

  const processedSourceIdentities = new Set<string>();
  const semanticItems: ConversationSemanticProjectionItem[] = [];
  const projectionPolicySnapshot =
    await loadConversationProjectionPolicyRules(pool);
  const presentationPolicySnapshot =
    await loadConversationPresentationPolicySnapshot(pool);
  const projectionRules = projectionPolicySnapshot.rules;
  for (const sourceRow of sourceRows.rows) {
    const hydratedSourceRow = await hydrateConversationProjectionRow(
      pool,
      provider,
      sourceRow
    );
    const logicalItem = await loadLogicalConversationProjectionItem(
      pool,
      provider,
      hydratedSourceRow
    );
    if (processedSourceIdentities.has(logicalItem.sourceIdentity)) {
      continue;
    }
    processedSourceIdentities.add(logicalItem.sourceIdentity);
    const row = logicalItem.row;
    const content = conversationItemContent(row);
    const actorType = actorFromConversationItem(row);
    const projectionPolicy = classifyConversationItemProjection(row, {
      actorType,
      content,
      projectionRules,
      presentationPolicy: presentationPolicySnapshot
    });
    if (!content || !actorType || !projectionPolicy.createMemoryEvent) {
      continue;
    }
    const itemUnitType = conversationSemanticUnitTypeForActor(actorType);
    if (itemUnitType !== unitType) {
      continue;
    }
    semanticItems.push({
      row,
      sourceIds: logicalItem.sourceIds,
      sourceIdentity: logicalItem.sourceIdentity,
      sourceHash: logicalItem.sourceHash,
      actorType,
      content,
      includeInEmbedding: projectionPolicy.includeInEmbedding,
      includeInLcm: projectionPolicy.includeInLcm,
      projectionPolicyKey: projectionPolicy.policyKey,
      projectionPolicyRevision: projectionPolicySnapshot.revision,
      projectionMetadata: canonicalProjectMetadata({
        metadata: row.metadata,
        sessionMetadata: row.session_metadata,
        sessionId: row.session_id,
        sessionProjectId: row.session_project_id,
        sessionCwd: row.session_cwd
      })
    });
  }

  if (semanticItems.length === 0) {
    return [];
  }

  const first = semanticItems[0]!;
  const model = stringField(first.row.metadata ?? {}, "model");
  const chunks = conversationSemanticUnitChunks(semanticItems, {
    model,
    maxTokens: projectionMaxTokens(),
    hardMaxTokens: projectionHardMaxTokens()
  });
  const sourceCapturedAt =
    semanticItems
      .map((item) => item.row.event_time ?? item.row.observed_at)
      .filter((value): value is Date => value instanceof Date)
      .sort((left, right) => left.getTime() - right.getTime())[0] ?? undefined;
  const sourceActors = uniqueOrderedStrings(
    semanticItems.map((item) => item.actorType)
  );
  const unitActor = conversationSemanticUnitActor(unitType, sourceActors);
  const allSourceIds = uniqueOrderedStrings(
    semanticItems.flatMap((item) => item.sourceIds)
  );
  const includeInLcmBySourceIdentity = new Map(
    semanticItems.map((item) => [item.sourceIdentity, item.includeInLcm])
  );
  const supportingSources = await pool.query<{ id: string }>(
    `
      select distinct ci.id
      from memory_event_sources mes
      join conversation_items ci on ci.id = mes.conversation_item_id
      where mes.memory_event_id = $2
        and mes.source_role = $3
        and ci.visibility = 'personal'
        and ci.owner_user_id = $1
        and ci.memory_excluded_at is null
      order by ci.id asc
    `,
    [input.actorUserId, input.memoryEventId, SUPPORTING_CONTEXT_SOURCE_ROLE]
  );
  const supportingSourceIds = supportingSources.rows.map((row) => row.id);
  const created: Array<{
    eventId: string;
    visibility: Visibility;
    includeInEmbedding: boolean;
    includeInLcm: boolean;
  }> = [];
  const originalMetadata = oldEvent.payload.metadata ?? {};
  const originalSealReason =
    oldEvent.seal_reason ??
    stringField(originalMetadata, "semanticBundleSealedReason") ??
    "source_event_rebuild";

  for (const chunk of chunks) {
    const embeddingContent = conversationSemanticChunkPolicyContent(
      chunk,
      "includeInEmbedding"
    );
    const lcmContent = conversationSemanticChunkPolicyContent(
      chunk,
      "includeInLcm"
    );
    const includeInEmbedding = embeddingContent.trim().length > 0;
    const includeInLcm = chunk.sourceIdentities.some(
      (sourceIdentity) =>
        includeInLcmBySourceIdentity.get(sourceIdentity) === true
    );
    const unitHash = createHash("sha256")
      .update(
        JSON.stringify({
          projectionVersion: CURRENT_CONVERSATION_PROJECTION_VERSION,
          rebuiltFromMemoryEventId: input.memoryEventId,
          unitType,
          sourceIdentities: chunk.sourceIdentities,
          chunkIndex: chunk.chunkIndex
        })
      )
      .digest("hex");
    const contentHash = createHash("sha256")
      .update(
        JSON.stringify({
          projectionVersion: CURRENT_CONVERSATION_PROJECTION_VERSION,
          rebuiltFromMemoryEventId: input.memoryEventId,
          unitType,
          sourceIdentities: chunk.sourceIdentities,
          sourceHashes: chunk.sourceHashes,
          content: chunk.content,
          embeddingContent,
          lcmContent,
          includeInEmbedding,
          includeInLcm,
          chunkIndex: chunk.chunkIndex
        })
      )
      .digest("hex");
    const event = await input.createMemoryEvent(
      { userId: input.actorUserId },
      {
        projectId: canonicalProjectId({
          metadata: first.row.metadata,
          sessionId: first.row.session_id,
          sessionProjectId: first.row.session_project_id,
          sessionCwd: first.row.session_cwd
        }),
        sessionId: first.row.session_id ?? undefined,
        turnId: first.row.turn_id ?? undefined,
        actor: unitActor,
        eventType: "captured",
        rawEventType: unitType,
        content: chunk.content,
        metadata: {
          ...conversationSemanticEventMetadata({
            first,
            chunk,
            allSourceIds,
            sourceActors,
            unitType,
            sealedReason: originalSealReason,
            includeInEmbedding,
            includeInLcm,
            embeddingContent,
            lcmContent,
            projectionVersion: CURRENT_CONVERSATION_PROJECTION_VERSION,
            model,
            rebuild: {
              reason: "source_event_deleted",
              memoryEventId: input.memoryEventId
            }
          }),
          projectionPolicyKey: first.projectionPolicyKey,
          projectionPolicyRevision: first.projectionPolicyRevision
        },
        visibility: first.row.visibility,
        sourceRuntime: conversationSourceRuntime(
          first.row.source_kind,
          first.row.metadata
        ),
        captureMethod: captureMethodForConversationItem({
          sourceTransport: first.row.source_transport
        }),
        idempotencyKey: `projection:rebuild:${unitType}:${unitHash}`,
        sourceHash: `projection:rebuild:${unitType}:${contentHash}`,
        capturedAt: sourceCapturedAt?.toISOString(),
        sourceEventTime: chunk.sourceEventTime?.toISOString(),
        sourceSequence: chunk.sourceSequence ?? undefined,
        tokenModel: model ?? undefined,
        sealReason: originalSealReason
      }
    );
    created.push({
      eventId: event.id,
      visibility: first.row.visibility,
      includeInEmbedding,
      includeInLcm
    });
    if (supportingSourceIds.length > 0) {
      await linkMemoryEventSources(
        pool,
        event.id,
        supportingSourceIds,
        SUPPORTING_CONTEXT_SOURCE_ROLE,
        chunk.sourceIds.length
      );
    }
  }

  return created;
};

const invalidateSemanticMemoryForDisplayEvent = async (
  pool: pg.Pool,
  input: {
    actorUserId: string;
    eventId: string;
    sourceTable: "messages" | "tool_events";
  }
): Promise<{
  affectedMemoryEventIds: string[];
  excludedConversationItemIds: string[];
}> => {
  const sourcePrefix = input.sourceTable === "messages" ? "message" : "tool";
  const excluded = await pool.query<{ id: string }>(
    `
      with display_source as (
        select
          owner_user_id,
          visibility,
          session_id,
          idempotency_key,
          source_hash,
          transcript_item_id
        from ${input.sourceTable}
        where id = $1
          and visibility = 'personal'
          and owner_user_id = $2
        limit 1
      ),
      matched_raw_sources as (
        select distinct ci.id
        from display_source ds
        join conversation_items ci
          on ci.visibility = ds.visibility
          and ci.owner_user_id = ds.owner_user_id
        where (
          ds.idempotency_key = $3 || ':' || coalesce(ci.logical_source_id, ci.id::text)
          or ds.source_hash = $3 || ':' || coalesce(ci.logical_source_id, ci.source_hash)
          or (
            ds.session_id is not distinct from ci.session_id
            and ds.transcript_item_id is not null
            and ci.source_sequence is not null
            and ds.transcript_item_id = ci.source_sequence::text
          )
          or (
            $3 = 'tool'
            and ds.session_id is not null
            and ci.session_id = ds.session_id
            and (
              ds.idempotency_key = concat(
                'tool:tool-call:',
                ds.session_id::text,
                ':',
                coalesce(
                  ci.metadata ->> 'toolCallId',
                  ci.metadata ->> 'callId',
                  ci.metadata #>> '{toolCall,id}'
                )
              )
              or ds.source_hash = concat(
                'tool:tool-call:',
                ds.session_id::text,
                ':',
                coalesce(
                  ci.metadata ->> 'toolCallId',
                  ci.metadata ->> 'callId',
                  ci.metadata #>> '{toolCall,id}'
                )
              )
            )
          )
        )
      ),
      raw_sources as (
        select distinct ci.id
        from conversation_items ci
        join matched_raw_sources matched
          on matched.id = ci.id
          or (
            ci.logical_source_id is not null
            and ci.logical_source_id = (
              select source.logical_source_id
              from conversation_items source
              where source.id = matched.id
            )
          )
        where ci.visibility = 'personal'
          and ci.owner_user_id = $2
      )
      update conversation_items ci
      set
        memory_excluded_at = coalesce(ci.memory_excluded_at, now()),
        memory_exclusion_reason = coalesce(ci.memory_exclusion_reason, 'source_event_deleted'),
        memory_excluded_by_user_id = coalesce(ci.memory_excluded_by_user_id, $2::uuid)
      from raw_sources rs
      where ci.id = rs.id
      returning ci.id
    `,
    [input.eventId, input.actorUserId, sourcePrefix]
  );
  const excludedIds = excluded.rows.map((row) => row.id);
  const affected = await pool.query<{ id: string }>(
    `
      with affected_memory_events as (
        select distinct mes.memory_event_id as id
        from memory_event_sources mes
        join memory_events me on me.id = mes.memory_event_id
        where mes.conversation_item_id = any($1::uuid[])
          and me.visibility = 'personal'
          and me.owner_user_id = $2
          and me.invalidated_at is null and pds_session_recall_ready(me.session_id) and me.personal_deleted_at is null
      )
      update memory_events me
      set
        invalidated_at = coalesce(me.invalidated_at, now()),
        invalidation_reason = coalesce(me.invalidation_reason, 'source_event_deleted')
      from affected_memory_events affected
      where me.id = affected.id
      returning me.id
    `,
    [excludedIds, input.actorUserId]
  );
  const affectedIds = affected.rows.map((row) => row.id);
  await invalidateDerivedMemoryForMemoryEvents(pool, affectedIds);
  await scheduleSemanticMemoryRebuilds(pool, {
    ownerUserId: input.actorUserId,
    memoryEventIds: affectedIds
  });
  return {
    affectedMemoryEventIds: affectedIds,
    excludedConversationItemIds: excludedIds
  };
};

const captureMethodForConversationItem = (
  item: Pick<ConversationItemInput, "sourceTransport">
): CaptureMethod => {
  if (item.sourceTransport === "mcp") {
    return "mcp";
  }
  if (item.sourceTransport === "web") {
    return "web";
  }
  return "api";
};

const embedTexts = async (
  texts: string[]
): Promise<{
  model: string;
  dimensions: number;
  vectors: number[][];
  measuredTokens: number | null;
}> => {
  const baseUrl = localEmbeddingServiceUrl();
  if (!baseUrl) {
    throw new Error("EMBEDDING_SERVICE_URL is not configured");
  }

  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/embed`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...embeddingServiceHeaders()
    },
    body: JSON.stringify({ texts })
  });
  const payload = (await response.json().catch(() => ({}))) as {
    model?: string;
    dimensions?: number;
    vectors?: number[][];
    measuredTokens?: number | null;
    artifactHash?: string;
    detail?: string;
  };

  if (!response.ok) {
    throw new Error(
      payload.detail ?? `embedding service failed with ${response.status}`
    );
  }
  if (
    !payload.model ||
    !matchesEmbeddingResponse(
      localEmbeddingModel(),
      payload.model,
      payload.artifactHash
    ) ||
    payload.dimensions !== localEmbeddingDimensions() ||
    !Array.isArray(payload.vectors)
  ) {
    throw new Error("embedding service returned an invalid response");
  }
  return {
    model: payload.model,
    dimensions: payload.dimensions,
    vectors: payload.vectors,
    measuredTokens:
      typeof payload.measuredTokens === "number" ? payload.measuredTokens : null
  };
};

const embedQueryTexts = (
  texts: string[]
): Promise<{
  model: string;
  dimensions: number;
  vectors: number[][];
  measuredTokens: number | null;
}> => embedTexts(texts.map(formatEmbeddingQuery));

const mapMemoryEvent = (row: {
  id: string;
  owner_user_id: string | null;
  visibility: Visibility;
  event_type: MemoryEventType;
  session_id: string | null;
  turn_id: string | null;
  payload: {
    actor?: MemoryActor;
    content?: string;
    metadata?: Record<string, unknown>;
    rawEventType?: string;
    projectId?: string;
  };
  token_count?: number | null;
  seal_reason?: string | null;
  created_at: Date;
}): MemoryEventRecord => ({
  id: row.id,
  projectId: row.payload.projectId ?? "",
  sessionId: row.session_id,
  turnId: row.turn_id,
  actor: row.payload.actor ?? "system",
  eventType: row.payload.rawEventType ?? row.event_type,
  content: row.payload.content ?? "",
  metadata: row.payload.metadata ?? {},
  tokenCount: row.token_count ?? null,
  sealReason: row.seal_reason ?? null,
  visibility: row.visibility,
  ownerUserId: row.owner_user_id,
  createdAt: row.created_at.toISOString()
});

const mapLcmNodeForSummarization = async (
  pool: pg.Pool | pg.PoolClient,
  row: LcmNodeForSummarizationRow,
  provider: EnvelopeEncryptionProvider | undefined,
  hydrateContext?: (event: LcmContextEvent) => Promise<LcmSourceItem>
): Promise<LcmNodeForSummarization> => {
  const hydratedRow = await hydrateMemoryNodeRow(pool, provider, row);
  let sourceItems = Array.isArray(hydratedRow.source_items_json)
    ? hydratedRow.source_items_json
    : [];

  if (
    hydratedRow.kind === "rollup" &&
    sourceItems.some((item) => item.kind === "lcm_child")
  ) {
    const children = await pool.query<{
      id: string;
      owner_user_id: string | null;
      depth: number;
      summary_text: string;
      summary_structured_json: Record<string, unknown> | null;
      summary_structured_schema_version: string | null;
      summary_model: string | null;
    }>(
      `
        select
          child.id,
          child.owner_user_id,
          child.depth,
          child.summary_text,
          child.summary_structured_json,
          child.summary_structured_schema_version,
          child.summary_model
        from memory_node_children mnc
        join memory_nodes child on child.id = mnc.child_memory_node_id
        where mnc.parent_memory_node_id = $1
          and child.invalidated_at is null and child.personal_deleted_at is null
        order by mnc.child_order asc
      `,
      [hydratedRow.id]
    );
    const hydratedChildren = await hydrateMemoryNodeRows(
      pool,
      provider,
      children.rows
    );
    const childSummaries = new Map(
      hydratedChildren.map((child) => {
        const structured = normalizeStoredLcmSummary({
          summaryText: child.summary_text,
          structuredSummary: child.summary_structured_json,
          pending: child.summary_model === null
        });
        return [
          child.id,
          {
            depth: child.depth,
            summaryText: JSON.stringify(structured)
          }
        ] as const;
      })
    );

    sourceItems = sourceItems.map((item) => {
      if (item.kind !== "lcm_child" || !item.nodeId) {
        return item;
      }
      const child = childSummaries.get(item.nodeId);
      if (!child) {
        return item;
      }
      return {
        ...item,
        text: child.summaryText,
        payload: {
          ...(typeof item.payload === "object" &&
          item.payload !== null &&
          !Array.isArray(item.payload)
            ? item.payload
            : {}),
          depth: child.depth
        }
      };
    });
  }

  return {
    id: hydratedRow.id,
    ownerUserId: hydratedRow.owner_user_id,
    visibility: hydratedRow.visibility,
    kind: hydratedRow.kind,
    depth: hydratedRow.depth,
    summaryText: hydratedRow.summary_text,
    sourceItems,
    contextItems:
      hydratedRow.kind === "leaf" && hydrateContext
        ? await loadLcmContextItems(pool, hydratedRow.id, hydrateContext)
        : [],
    sourceTokenEstimate: hydratedRow.source_token_estimate,
    summaryTokenEstimate: hydratedRow.summary_token_estimate,
    summaryModel: hydratedRow.summary_model,
    summaryPromptVersion: hydratedRow.summary_prompt_version,
    summaryStructuredJson: hydratedRow.summary_structured_json,
    summaryStructuredSchemaVersion:
      hydratedRow.summary_structured_schema_version,
    lcmAlgorithmVersion: hydratedRow.lcm_algorithm_version
  };
};

const lcmSummaryInputRevisionHash = (node: LcmNodeForSummarization): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        kind: node.kind,
        depth: node.depth,
        sourceItems: node.sourceItems,
        contextPolicy: "immediate-next-memory-event-v1",
        contextItems: node.contextItems ?? [],
        lcmAlgorithmVersion: node.lcmAlgorithmVersion
      })
    )
    .digest("hex");

const lcmSummaryWorkIdentity = (
  inputRevisionHash: string,
  compatibilityContractHash: string
): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        workClass: "lcm_summary",
        inputRevisionHash,
        compatibilityContractHash
      })
    )
    .digest("hex");

const lcmClaimError = (
  name: "LcmSummaryClaimLostError" | "LcmSummaryInputStaleError",
  message: string
): Error => Object.assign(new Error(message), { name });

class RetryProjectionItems extends Error {}

// A database interruption is not evidence that the source item is malformed.
const throwIfProjectionInterrupted = (error: unknown): void => {
  while (error instanceof RetryProjectionItems) error = error.cause;
  // node-postgres can report a socket close without a SQLSTATE.
  if (
    error instanceof Error &&
    error.message === "Connection terminated unexpectedly"
  ) {
    throw error;
  }
  if (!isRecord(error)) return;
  const code = stringField(error, "code");
  if (
    code &&
    /^(?:08...|40...|53...|55P03|57P0[123]|57014|ECONNRESET|EPIPE|ETIMEDOUT)$/.test(
      code
    )
  )
    throw error;
};

export const createMemorySourceRepository = (
  pool: pg.Pool,
  options: MemorySourceRepositoryOptions = {}
): MemorySourceRepository => buildMemorySourceRepository(pool, options);

// Historical Projection and LCM often process the same event in quick
// succession. Share only exact counts computed here, never text or a count
// supplied by a synced event. Hash UTF-16 code units without replacement.
const historicalCountKey = (owner: string, encoding: string, text: string) =>
  createHash("sha256")
    .update(owner)
    .update(":")
    .update(encoding)
    .update(":")
    .update(text, "utf16le")
    .digest("base64");

const buildMemorySourceRepository = (
  pool: pg.Pool,
  options: MemorySourceRepositoryOptions,
  historicalBatch?: { deadlineAt: number | null },
  historicalCounts = new Map<string, number>()
): MemorySourceRepository => {
  const countTokensForModel = historicalBatch
    ? createProjectionTokenCounter()
    : defaultCountTokensForModel;
  const estimateProjectionTokens: typeof estimateTokens = (text, options) =>
    countTokensForModel(text, options).tokens;
  const db = createDb(pool);
  // A successful write already has the payload in memory. Only duplicate
  // recovery needs to read the stored (possibly encrypted) payload.
  type MemoryEventRow = {
    id: string;
    owner_user_id: string | null;
    visibility: Visibility;
    event_type: MemoryEventType;
    session_id: string | null;
    turn_id: string | null;
    token_count: number | null;
    seal_reason: string | null;
    created_at: Date;
  };
  const prepareEvent = (actor: ActorContext, input: EventWriteInput) => {
    const ownerUserId = actor.userId;
    const payload: MemoryEventPayload = {
      actor: input.actor,
      content: input.content,
      metadata: input.metadata ?? {},
      rawEventType: input.rawEventType,
      projectId: input.projectId
    };
    const suppressPlaintextPayload =
      managedCloudPlaintextMemoryPayloadsDisabled() ||
      input.rawEventType === "personal_note_revision";
    if (suppressPlaintextPayload && !options.envelopeEncryptionProvider) {
      throw new Error(
        "Envelope encryption provider is required when plaintext Memory Event payload storage is disabled"
      );
    }
    const payloadForStorage = suppressPlaintextPayload
      ? redactMemoryEventPayloadForPlaintextStorage(payload)
      : payload;
    const rawConversationItemIds = rawConversationItemIdsFromMetadata(
      input.metadata
    );
    const capturedAt = input.capturedAt ? new Date(input.capturedAt) : null;
    if (capturedAt && Number.isNaN(capturedAt.getTime())) {
      throw new Error("capturedAt must be a valid timestamp");
    }
    const sourceEventTime = input.sourceEventTime
      ? new Date(input.sourceEventTime)
      : null;
    if (sourceEventTime && Number.isNaN(sourceEventTime.getTime())) {
      throw new Error("sourceEventTime must be a valid timestamp");
    }
    const tokenCountResult = countTokensForModel(input.content, {
      model: input.tokenModel ?? "gpt-5.4-mini"
    });
    const tokenCount = tokenCountResult.tokens;
    if (
      historicalBatch &&
      tokenCountResult.tokenizer === "js-tiktoken" &&
      input.metadata?.includeInLcm !== false
    ) {
      const key = historicalCountKey(
        ownerUserId,
        tokenCountResult.encoding,
        input.content
      );
      historicalCounts.set(key, tokenCount);
      if (historicalCounts.size > 2048)
        historicalCounts.delete(historicalCounts.keys().next().value!);
    }
    const includeInEmbedding = input.metadata?.includeInEmbedding !== false;
    const includeInLcm = input.metadata?.includeInLcm !== false;
    const projectionPolicyKey =
      stringField(input.metadata ?? {}, "projectionPolicyKey") ?? null;
    const projectionPolicyRevision =
      numberField(input.metadata ?? {}, "projectionPolicyRevision") ?? null;
    const projectionAlgorithmVersion =
      stringField(input.metadata ?? {}, "projectionVersion") ?? null;
    const tokenCounter = tokenCounterIdentity(tokenCountResult);
    const persistMemoryEventEncryptedPayload = async (
      row: MemoryEventRow,
      plaintextPayload: MemoryEventPayload,
      client: pg.Pool | pg.PoolClient = pool
    ): Promise<void> => {
      if (!options.envelopeEncryptionProvider) {
        return;
      }
      await upsertEncryptedFieldPayloadWithClient(
        client,
        { userId: ownerUserId },
        options.envelopeEncryptionProvider,
        {
          sourceTable: "memory_events",
          sourceId: row.id,
          sourceColumn: "payload",
          plaintext: plaintextPayload,
          rowFamily: "memory_event",
          scope: {
            tenantId: ownerUserId,
            projectId:
              typeof plaintextPayload.projectId === "string"
                ? plaintextPayload.projectId
                : null,
            objectClass: "memory_event"
          },
          aad: {
            eventType: row.event_type,
            sessionId: row.session_id,
            turnId: row.turn_id,
            actor: plaintextPayload.actor
          }
        }
      );
    };
    const eventValues = {
      actor_user_id: actor.userId,
      owner_user_id: ownerUserId,
      visibility: input.visibility,
      event_type: input.eventType,
      source_runtime: input.sourceRuntime ?? null,
      capture_method: input.captureMethod ?? "mcp",
      session_id: input.sessionId ?? null,
      turn_id: input.turnId ?? null,
      idempotency_key: input.idempotencyKey ?? null,
      source_hash: input.sourceHash ?? null,
      payload: payloadForStorage,
      token_count: tokenCount,
      seal_reason: input.sealReason ?? null,
      captured_at: capturedAt,
      source_event_time: sourceEventTime,
      source_sequence: input.sourceSequence ?? null,
      include_in_embedding: includeInEmbedding,
      include_in_lcm: includeInLcm,
      projection_policy_key: projectionPolicyKey,
      projection_policy_revision: projectionPolicyRevision,
      projection_algorithm_version: projectionAlgorithmVersion,
      token_counter: tokenCounter
    } satisfies Record<EventField, unknown>;
    const upsertMemoryEventParams = eventFields.map(
      ([name]) => eventValues[name]
    );
    return {
      payload,
      suppressPlaintextPayload,
      rawConversationItemIds,
      persistMemoryEventEncryptedPayload,
      upsertMemoryEventParams
    };
  };
  const encryptedPayloadRepository = createEncryptedPayloadRepository(pool);
  const settingsRepository = createSettingsRepository(db);
  const requireEnvelopeEncryptionProvider = (): EnvelopeEncryptionProvider => {
    if (!options.envelopeEncryptionProvider) {
      throw new Error(
        "Envelope encryption provider is required for collaboration and Shared Memory"
      );
    }
    return options.envelopeEncryptionProvider;
  };
  const requireOwnerPrivateReplicaEnvelopeEncryptionProvider =
    (): EnvelopeEncryptionProvider => {
      if (!options.ownerPrivateReplicaEnvelopeEncryptionProvider) {
        throw new Error(
          "A distinct owner-private replica envelope encryption provider is required for Shared Memory"
        );
      }
      return options.ownerPrivateReplicaEnvelopeEncryptionProvider;
    };
  const sharedMemoryRepository = createSharedMemoryRepository(pool, {
    resolveTeamEncryptionProvider: () =>
      Promise.resolve(
        options.teamEnvelopeEncryptionProvider ??
          requireEnvelopeEncryptionProvider()
      ),
    resolvePersonalEncryptionProvider: () =>
      Promise.resolve(requireEnvelopeEncryptionProvider()),
    resolveSharingRuleEncryptionProvider: () =>
      Promise.resolve(requireOwnerPrivateReplicaEnvelopeEncryptionProvider()),
    resolveOwnerPrivateReplicaEncryptionProvider: () =>
      Promise.resolve(requireOwnerPrivateReplicaEnvelopeEncryptionProvider())
  });
  const curatedMemoryRepository = createCuratedMemoryRepository(pool, {
    envelopeEncryptionProvider: options.envelopeEncryptionProvider,
    onCuratedMemoryChanged: async (actor, client) => {
      const transactionalSharedMemoryRepository = createSharedMemoryRepository(
        createSavepointPool(client, "curated_memory"),
        {
          inheritTransactionIsolation: true,
          resolveTeamEncryptionProvider: () =>
            Promise.resolve(
              options.teamEnvelopeEncryptionProvider ??
                requireEnvelopeEncryptionProvider()
            ),
          resolvePersonalEncryptionProvider: () =>
            Promise.resolve(requireEnvelopeEncryptionProvider()),
          resolveOwnerPrivateReplicaEncryptionProvider: () =>
            Promise.resolve(
              requireOwnerPrivateReplicaEnvelopeEncryptionProvider()
            )
        }
      );
      await transactionalSharedMemoryRepository.reconcileCuratedGrantRepresentations(
        actor
      );
    }
  });
  const hasMemoryEventEncryptionProvider =
    Boolean(options.envelopeEncryptionProvider) ||
    Boolean(options.ownerPrivateReplicaEnvelopeEncryptionProvider);
  const resolveMemoryEventEncryptionProvider = async (
    memoryEventId: string
  ): Promise<EnvelopeEncryptionProvider> => {
    const result = await pool.query<{ encryption_scope: string }>(
      `select encryption_scope
       from encrypted_field_payloads
       where source_table='memory_events'
         and source_id=$1
         and source_column='payload'
         and invalidated_at is null
       limit 1`,
      [memoryEventId]
    );
    if (result.rows[0]?.encryption_scope === "owner_private_replica") {
      return requireOwnerPrivateReplicaEnvelopeEncryptionProvider();
    }
    return requireEnvelopeEncryptionProvider();
  };
  const writeMemoryEvent = async (
    actor: ActorContext,
    input: EventWriteInput,
    prepared?: ReturnType<typeof prepareEvent>
  ) => {
    if (input.sessionId) {
      const visibleSession = await pool.query<{ id: string }>(
        writableEventSessionSql(false),
        [actor.userId, input.sessionId]
      );
      if (visibleSession.rowCount === 0) {
        throw new Error(
          "Session not found or not visible; synchronized replica is read-only"
        );
      }
    }

    const ownerUserId = actor.userId;
    const {
      payload,
      suppressPlaintextPayload,
      rawConversationItemIds,
      persistMemoryEventEncryptedPayload,
      upsertMemoryEventParams
    } = prepared ?? prepareEvent(actor, input);
    const previousProjection =
      input.idempotencyKey?.startsWith("projection:") === true
        ? (
            await pool.query<{ id: string; source_hash: string | null }>(
              `
                  select id, source_hash
                  from memory_events
                  where owner_user_id = $1
                    and visibility = $2::visibility_scope
                    and idempotency_key = $3
                    and invalidated_at is null
                  limit 1
                `,
              [ownerUserId, input.visibility, input.idempotencyKey]
            )
          ).rows[0]
        : undefined;

    const refreshSql = `
      with refreshed as (
        update memory_events
        set
          source_runtime = ${eventParameter("source_runtime")},
          capture_method = ${eventParameter("capture_method")},
          session_id = coalesce(${eventParameter("session_id")}, memory_events.session_id),
          turn_id = coalesce(${eventParameter("turn_id")}, memory_events.turn_id),
          source_hash = ${eventParameter("source_hash")},
          payload = ${eventParameter("payload")},
          include_in_embedding = ${eventParameter("include_in_embedding")},
          include_in_lcm = ${eventParameter("include_in_lcm")},
          projection_policy_key = ${eventParameter("projection_policy_key")},
          projection_policy_revision = ${eventParameter("projection_policy_revision")},
          projection_algorithm_version = ${eventParameter("projection_algorithm_version")},
          token_counter = ${eventParameter("token_counter")},
          token_count = ${eventParameter("token_count")},
          seal_reason = coalesce(${eventParameter("seal_reason")}, memory_events.seal_reason),
          captured_at = coalesce(${eventParameter("captured_at")}::timestamptz, now()),
          source_event_time = coalesce(${eventParameter("source_event_time")}, memory_events.source_event_time),
          source_sequence = coalesce(${eventParameter("source_sequence")}, memory_events.source_sequence),
          invalidated_at = null,
          invalidation_reason = null,
          updated_at = now()
        where ${eventParameter("idempotency_key")}::text like 'projection:%'
          and memory_events.idempotency_key = ${eventParameter("idempotency_key")}
          and memory_events.visibility = ${eventParameter("visibility")}::visibility_scope
          and memory_events.owner_user_id = ${eventParameter("owner_user_id")}
        returning
          id, owner_user_id, visibility, event_type, session_id, turn_id,
          token_count, seal_reason, created_at
      ),`;
    const upsertMemoryEventSql = `
      ${refreshSql}
      inserted as (
        insert into memory_events (${eventColumns})
        select ${eventValuesSql}
        where not exists (select 1 from refreshed)
        on conflict do nothing
        returning
          id, owner_user_id, visibility, event_type, session_id, turn_id,
          token_count, seal_reason, created_at
      )
      select * from refreshed union all
      select * from inserted
    `;

    const upsertedRow = suppressPlaintextPayload
      ? await (async (): Promise<MemoryEventRow | undefined> => {
          const client = await pool.connect();
          try {
            await client.query("begin");
            const result = await client.query<MemoryEventRow>(
              upsertMemoryEventSql,
              upsertMemoryEventParams
            );
            const row = result.rows[0];
            if (row) {
              await persistMemoryEventEncryptedPayload(row, payload, client);
            }
            await client.query("commit");
            return row;
          } catch (error) {
            await client.query("rollback");
            throw error;
          } finally {
            client.release();
          }
        })()
      : await (async (): Promise<MemoryEventRow | undefined> => {
          const result = await pool.query<MemoryEventRow>({
            text: upsertMemoryEventSql,
            values: upsertMemoryEventParams
          });
          const row = result.rows[0];
          if (row) {
            await persistMemoryEventEncryptedPayload(row, payload);
          }
          return row;
        })();

    const insertedRow = upsertedRow;

    if (insertedRow) {
      if (
        previousProjection &&
        previousProjection.id === insertedRow.id &&
        previousProjection.source_hash !== (input.sourceHash ?? null)
      ) {
        await invalidateDerivedMemoryForMemoryEvents(pool, [insertedRow.id]);
      }
      const hydratedRow = {
        ...insertedRow,
        payload
      };
      await linkMemoryEventSources(
        pool,
        insertedRow.id,
        rawConversationItemIds
      );
      await applyProvisionalCapturedSessionTitle(pool, {
        ownerUserId,
        sessionId: insertedRow.session_id,
        actor: input.actor,
        content: input.content,
        metadata: input.metadata
      });
      return mapMemoryEvent(hydratedRow);
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const duplicate = await pool.query<
        MemoryEventRow & { payload: MemoryEventPayload }
      >(
        `
          select
            me.id, me.owner_user_id, me.visibility, me.event_type,
            me.session_id, me.turn_id, me.token_count, me.seal_reason,
            me.payload, me.created_at
          from memory_events me
          where (
              ($2::text is not null and me.idempotency_key = $2)
              or ($3::text is not null and me.source_hash = $3)
            )
            and me.visibility = 'personal'
            and me.owner_user_id = $1
          order by
            case
              when $2::text is not null and me.idempotency_key = $2 then 0
              when $3::text is not null and me.source_hash = $3 then 1
              else 2
            end,
            me.created_at desc
          limit 1
        `,
        [actor.userId, input.idempotencyKey ?? null, input.sourceHash ?? null]
      );
      const duplicateRow = duplicate.rows[0];
      if (duplicateRow) {
        const duplicatePayload =
          duplicateRow.payload.contentEncrypted === true
            ? ((await decryptAuthorizedMemoryEventPayload(
                pool,
                await resolveMemoryEventEncryptionProvider(duplicateRow.id),
                {
                  ownerUserId: duplicateRow.owner_user_id,
                  memoryEventId: duplicateRow.id
                }
              )) ?? payload)
            : duplicateRow.payload;
        await linkMemoryEventSources(
          pool,
          duplicateRow.id,
          rawConversationItemIds
        );
        await persistMemoryEventEncryptedPayload(
          duplicateRow,
          duplicatePayload
        );
        return mapMemoryEvent({
          ...duplicateRow,
          payload: duplicatePayload
        });
      }
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }

    throw Object.assign(
      new Error(
        "Duplicate memory event conflicts with memory outside caller visibility"
      ),
      { statusCode: 409 }
    );
  };

  const resolveMemoryNodeEncryptionProvider = async (
    memoryNodeId: string
  ): Promise<EnvelopeEncryptionProvider> => {
    const result = await pool.query<{ encryption_scope: string }>(
      `select encryption_scope
       from encrypted_field_payloads
       where source_table='memory_nodes'
         and source_id=$1
         and source_column='summary_text'
         and invalidated_at is null
       limit 1`,
      [memoryNodeId]
    );
    if (result.rows[0]?.encryption_scope === "owner_private_replica") {
      return requireOwnerPrivateReplicaEnvelopeEncryptionProvider();
    }
    return requireEnvelopeEncryptionProvider();
  };
  const hydrateLcmContextEvent = async (
    event: LcmContextEvent
  ): Promise<LcmSourceItem> => {
    let payload = event.payload;
    if (payload.contentEncrypted === true) {
      const decrypted = await decryptAuthorizedMemoryEventPayload(
        pool,
        await resolveMemoryEventEncryptionProvider(event.id),
        { ownerUserId: event.owner_user_id, memoryEventId: event.id }
      );
      if (!decrypted) throw new Error("LCM context event cannot be decrypted");
      payload = decrypted;
    }
    return {
      kind: "memory_event",
      sourceTable: "memory_events",
      sourceId: event.id,
      visibility: event.visibility,
      actor: payload.actor,
      turnId: event.turn_id,
      createdAt: event.captured_at.toISOString(),
      occurredAt: (event.source_event_time ?? event.captured_at).toISOString(),
      capturedAt: event.captured_at.toISOString(),
      text: memoryEventLcmContent(payload) ?? "",
      payload: lcmSourcePayloadForEvent({ ...event, payload }),
      position: 0
    };
  };
  const hydrateRepositoryMemoryNodeRow = async <
    T extends HydratableMemoryNodeRow
  >(
    client: pg.Pool | pg.PoolClient,
    row: T
  ): Promise<T> =>
    hydrateMemoryNodeRow(
      client,
      encryptedMemoryNodeColumns(row).size > 0
        ? await resolveMemoryNodeEncryptionProvider(row.id)
        : options.envelopeEncryptionProvider,
      row
    );
  const floatingKinRawReader = async () => {
    const [projectionPolicy, presentationPolicy] = await Promise.all([
      loadConversationProjectionPolicyRules(pool),
      loadConversationPresentationPolicySnapshot(pool)
    ]);
    return async (candidate: FloatingKinRawRow) => {
      const row = {
        ...candidate,
        ...(await hydrateConversationProjectionRow(
          pool,
          options.envelopeEncryptionProvider,
          candidate
        ))
      };
      const actorType = actorFromConversationItem(row);
      const content = floatingKinTranscriptText(row, actorType);
      const decision = classifyConversationItemProjection(row, {
        projectionRules: projectionPolicy.rules,
        presentationPolicy,
        content,
        actorType
      });
      const eligible =
        !classifyApprovalActivity({ metadata: row.metadata }) &&
        decision.createMessage &&
        decision.includeInLcm &&
        decision.presentation.renderer === "message";
      return { row, actorType, content: eligible ? content : "" };
    };
  };
  const rawEvidenceItem = (
    row: FloatingKinRawRow,
    text: string
  ): FloatingKinEvidence["items"][number] => ({
    id: row.id,
    sessionId: row.session_id!,
    kind: "conversation_item",
    occurredAt: row.event_time!.toISOString(),
    text: text.slice(0, floatingKinEvidenceTextLimit)
  });
  const readFloatingKinRawEvidence = async (
    actor: ActorContext,
    sessionId: string,
    previewRoles?: Map<string, FloatingKinPreviewSide>
  ): Promise<FloatingKinEvidence | null> => {
    const { rows } = await readFloatingKinRawRows<FloatingKinRawRow>(
      pool,
      actor,
      sessionId,
      { preview: Boolean(previewRoles) }
    );
    const head = rows[0];
    if (!head || head.turn_closed) return null;
    const gap = { items: [], truncated: true };
    if (head.evidence_turn === "turnless") return gap;
    const readRaw = await floatingKinRawReader();
    const items: FloatingKinEvidence["items"] = [];
    const hydrated: FloatingKinRawRow[] = [];
    let sequence = Infinity;
    let truncated = false;
    let initiating: FloatingKinRawRow | undefined;
    const recentSince = Date.now() - 30 * 60 * 1000;
    try {
      for (const candidate of rows.slice(0, floatingKinEvidenceLimit)) {
        if (
          initiating &&
          !candidate.external_item_id?.startsWith(
            `main:${initiating.external_turn_id}:`
          )
        )
          break;
        if (
          !sameFloatingKinTurn(head, candidate) ||
          candidate.turn_closed ||
          !candidate.event_time ||
          (previewRoles && candidate.observed_at.getTime() <= recentSince) ||
          candidate.source_sequence === null ||
          candidate.source_sequence >= sequence
        )
          return gap;
        sequence = candidate.source_sequence;
        const { row, actorType, content } = await readRaw(candidate);
        hydrated.push(row);
        if (!content) continue;
        if (isOversizedClaudeInitiatingBlock(row, actorType, content))
          return gap;
        truncated ||= content.length > floatingKinEvidenceTextLimit;
        // A sealed source may establish the boundary, but only Projection supplies its preview.
        if (!previewRoles || !candidate.has_sealed_projection) {
          items.push(rawEvidenceItem(row, content));
          if (actorType === "user") previewRoles?.set(row.id, "request");
          else if (actorType === "agent" || actorType === "assistant")
            previewRoles?.set(row.id, "reply");
        }
        if (actorType === "user") {
          if (row.source_kind !== "claude-code")
            return { items: items.reverse(), truncated };
          initiating ??= row;
        }
      }
    } catch {
      return gap;
    }
    return initiating && completeClaudeInitiatingMessage(hydrated, initiating)
      ? { items: items.reverse(), truncated }
      : gap;
  };
  const readFloatingKinPreviewSnippets = async (
    actor: ActorContext,
    sessionId: string
  ) => {
    const previewRoles = new Map<string, FloatingKinPreviewSide>();
    const [raw, projected] = await Promise.all([
      readFloatingKinRawEvidence(actor, sessionId, previewRoles),
      readFloatingKinProjectedPreview(pool, actor, sessionId)
    ]);
    const snippets: Pick<
      NonNullable<FloatingKinPreview>,
      FloatingKinPreviewSide
    > = { request: null, reply: null };
    const add = (
      side: FloatingKinPreviewSide,
      content: string | null,
      occurredAt: string
    ) => {
      const text = boundedFloatingKinPreviewText(content);
      if (
        text &&
        (!snippets[side] || snippets[side].occurredAt <= occurredAt)
      ) {
        snippets[side] = { text, occurredAt };
      }
    };
    for (const { id, role, content, event_time } of projected) {
      const plaintext =
        content !== ENCRYPTED_MESSAGE_CONTENT
          ? content
          : options.envelopeEncryptionProvider
            ? await decryptAuthorizedEncryptedFieldPayload(
                pool,
                options.envelopeEncryptionProvider,
                {
                  ownerUserId: actor.userId,
                  sourceTable: "messages",
                  sourceId: id,
                  sourceColumn: "content"
                }
              )
            : null;
      add(
        role === "user" ? "request" : "reply",
        typeof plaintext === "string" ? plaintext : null,
        event_time.toISOString()
      );
    }
    // Only items returned by the existing unfinished-turn proof can become snippets.
    for (const item of raw?.items ?? []) {
      const side = previewRoles.get(item.id);
      if (side) add(side, item.text, item.occurredAt);
    }
    return snippets;
  };
  const floatingKinSealedPayload = async (
    actor: ActorContext,
    row: FloatingKinSealedRow
  ) =>
    row.payload.contentEncrypted === true
      ? decryptAuthorizedMemoryEventPayload(
          pool,
          await resolveMemoryEventEncryptionProvider(row.id),
          {
            ownerUserId: actor.userId,
            memoryEventId: row.id
          }
        )
      : row.payload;

  const revalidateFloatingKinRawEvidence = async (
    actor: ActorContext,
    input: Extract<FloatingKinEvidenceRequest, { action: "conversation" }>,
    ids: string[]
  ): Promise<FloatingKinEvidence["items"]> => {
    const { rows } = await readFloatingKinRawRows<FloatingKinRawRow>(
      pool,
      actor,
      input.sessionId,
      { evidenceIds: ids }
    );
    if (!rows.length) return [];
    const needsSeal = (row: FloatingKinRawRow) =>
      row.turn_closed || row.has_sealed_projection;
    const readRaw = await floatingKinRawReader();
    const claudeInitiations = new Map<string, number | null>();
    const proveClaudeInitiation = async (row: FloatingKinRawRow) => {
      const key = JSON.stringify([
        row.evidence_project,
        row.external_thread_id,
        row.evidence_turn,
        row.external_turn_id,
        row.source_adapter_version
      ]);
      if (!claudeInitiations.has(key)) {
        const { rows: candidates } =
          await readFloatingKinRawRows<FloatingKinRawRow>(
            pool,
            actor,
            input.sessionId,
            { initiatingFor: row.id }
          );
        const blocks = await Promise.all(candidates.map(readRaw));
        const first = blocks.at(-1)?.row;
        claudeInitiations.set(
          key,
          first &&
            blocks.length <= floatingKinEvidenceLimit &&
            blocks.some(
              (block) => block.actorType === "user" && block.content
            ) &&
            !blocks.some(({ row, actorType, content }) =>
              isOversizedClaudeInitiatingBlock(row, actorType, content)
            ) &&
            completeClaudeInitiatingMessage(
              blocks.map((block) => block.row),
              first
            )
            ? first.source_sequence
            : null
        );
      }
      const sequence = claudeInitiations.get(key);
      return (
        sequence != null &&
        row.source_sequence != null &&
        row.source_sequence >= sequence
      );
    };
    const items: FloatingKinEvidence["items"] = [];
    for (const candidate of rows) {
      if (
        candidate.evidence_turn === "turnless" ||
        candidate.source_sequence === null
      )
        continue;
      try {
        const { row, content, actorType } = await readRaw(candidate);
        if (
          !content ||
          isOversizedClaudeInitiatingBlock(row, actorType, content)
        )
          continue;
        if (needsSeal(row)) {
          const { rows: matches } =
            await readFloatingKinSealedRows<FloatingKinSealedRow>(
              pool,
              actor,
              input,
              row.id
            );
          const event = matches[0];
          if (matches.length !== 1 || event?.matching_raw_count !== 1) continue;
          const payload = await floatingKinSealedPayload(actor, event);
          const source = floatingKinSealedMessageText(
            payload,
            event.source_event_time,
            row
          );
          if (source?.text !== content) continue;
        } else if (row.source_kind === "claude-code") {
          if (!(await proveClaudeInitiation(row))) continue;
        } else if (actorType !== "user") {
          const { rows: candidates } =
            await readFloatingKinRawRows<FloatingKinRawRow>(
              pool,
              actor,
              input.sessionId,
              { initiatingFor: row.id }
            );
          const users = await Promise.all(candidates.map(readRaw));
          if (
            !users.some(
              (user) =>
                !user.row.turn_closed &&
                user.actorType === "user" &&
                user.content
            )
          )
            continue;
        }
        items.push(rawEvidenceItem(row, content));
      } catch {
        // Unreadable evidence cannot be revalidated.
      }
    }
    return items;
  };
  const readFloatingKinSealedEvidence = async (
    actor: ActorContext,
    input: FloatingKinEvidenceRequest
  ): Promise<FloatingKinEvidence> => {
    const result = await readFloatingKinSealedRows<FloatingKinSealedRow>(
      pool,
      actor,
      input
    );
    const evidence: FloatingKinEvidence = { items: [], truncated: false };
    for (const row of result.rows) {
      if (evidence.items.length === floatingKinEvidenceLimit) {
        evidence.truncated = true;
        break;
      }
      try {
        const payload = await floatingKinSealedPayload(actor, row);
        const source = floatingKinSealedMessageText(
          payload,
          row.source_event_time
        );
        if (!source) {
          evidence.truncated = true;
          continue;
        }
        evidence.truncated ||=
          source.text.length > floatingKinEvidenceTextLimit;
        evidence.items.push({
          id: row.id,
          sessionId: row.session_id,
          kind: "memory_event",
          occurredAt: source.occurredAt,
          text: source.text.slice(0, floatingKinEvidenceTextLimit)
        });
      } catch {
        evidence.truncated = true;
      }
    }
    evidence.items.reverse();
    return evidence;
  };

  const hydrateRepositoryMemoryNodeRows = async <
    T extends HydratableMemoryNodeRow
  >(
    client: pg.Pool | pg.PoolClient,
    rows: T[]
  ): Promise<T[]> =>
    Promise.all(rows.map((row) => hydrateRepositoryMemoryNodeRow(client, row)));

  const localEmbedding = createLocalEmbeddingStatusRepository();
  const repository: MemorySourceRepository = {
    ...createRepositoryReviewRepository(pool),
    // Drizzle fragments cover table-shaped account, auth session, audit, and settings workflows.
    // Dense graph, vector, retrieval, and LCM paths stay raw SQL in this module.
    ...createUserApiTokenRepository(db),
    ...settingsRepository,
    ...createAuthSessionRepository(db),
    ...createDeviceCredentialRepository(db),
    ...createExternalAuthRepository(db),
    ...createAuditRepository(db),
    ...createTeamAccessRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider
    }),
    ...createCollaborationRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider,
      teamEnvelopeEncryptionProvider: options.teamEnvelopeEncryptionProvider
    }),
    ...sharedMemoryRepository,
    ...createTeamConversationSourceRepository(pool),
    ...createHighRiskActionRepository(db, {
      pool,
      envelopeEncryptionProvider: options.envelopeEncryptionProvider,
      teamEnvelopeEncryptionProvider:
        options.teamEnvelopeEncryptionProvider ??
        options.envelopeEncryptionProvider,
      ownerPrivateReplicaEnvelopeEncryptionProvider:
        options.ownerPrivateReplicaEnvelopeEncryptionProvider
    }),
    ...createCapturedSessionRepository(pool),
    getFloatingKinActivity: (actor) => getFloatingKinActivity(pool, actor),
    async getFloatingKinPreview(actor, { sessionId }) {
      const header = await readFloatingKinPreviewHeader(pool, actor, sessionId);
      if (!header) return null;
      return {
        title: boundedFloatingKinPreviewText(header.title),
        projectName: boundedFloatingKinPreviewText(header.project_name),
        ...(await readFloatingKinPreviewSnippets(actor, sessionId))
      };
    },
    async getFloatingKinEvidence(actor, input) {
      if (input.evidenceIds && input.action === "conversation") {
        const [raw, sealed] = await Promise.all([
          revalidateFloatingKinRawEvidence(actor, input, input.evidenceIds),
          readFloatingKinSealedEvidence(actor, input)
        ]);
        const byId = new Map(
          [...raw, ...sealed.items].map((item) => [item.id, item])
        );
        return {
          items: input.evidenceIds.flatMap(
            (id) => byId.get(id.toLowerCase()) ?? []
          ),
          truncated: sealed.truncated
        };
      }
      if (input.action === "project")
        return readFloatingKinSealedEvidence(actor, input);
      const raw = await readFloatingKinRawEvidence(actor, input.sessionId);
      const rawBytes =
        raw?.items.reduce(
          (bytes, item) => bytes + Buffer.byteLength(JSON.stringify(item)) + 1,
          0
        ) ?? 0;
      if (raw?.items.length && rawBytes <= floatingKinEvidenceBudgetBytes)
        return raw;
      const sealed = await readFloatingKinSealedEvidence(actor, input);
      return {
        ...sealed,
        truncated:
          sealed.truncated ||
          Boolean(raw?.truncated) ||
          rawBytes > floatingKinEvidenceBudgetBytes
      };
    },
    ...createPersonalMembershipRepository(pool),
    ...createPersonalProjectDefaultRepository(pool),
    ...createPersonalMembershipReviewRepository(pool),
    ...createPersonalSelectionConsumerRepository(pool),
    personalInventorySelections:
      createPersonalInventorySelectionRepository(pool),
    ...createPersonalProjectRuleRepository(pool),
    ...createPersonalProjectBatchRepository(pool),
    ...createPersonalProjectExclusionRepository(pool),
    ...createPersonalSourceCorrectionRepository(pool),
    ...createPersonalFolderHintEvidenceRepository(pool),
    ...createPersonalConversationOrganizationRepository(pool),
    ...createConversationItemRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider,
      resolveCapturePolicy: (actor, input, client) =>
        createSettingsRepository(createDb(client)).getEffectiveCapturePolicy(
          actor,
          input
        )
    }),
    ...createConversationSourceJournalRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider
    }),
    ...createConversationPresentationRepository(pool),
    ...createManagedConversationRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider
    }),
    ...createManagedTerminalRepository(pool),
    ...createDevelopmentWorkspaceSnapshotRepository(pool),
    ...createManagedConversationForkRepository(pool),
    ...createManagedConversationTransferRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider
    }),
    ...createHistoricalImportRepository(pool),
    ...createCrossIdentitySyncRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider,
      ownerPrivateReplicaEnvelopeEncryptionProvider:
        options.ownerPrivateReplicaEnvelopeEncryptionProvider
    }),
    ...createPersonalDeviceSyncRepository(pool),
    personalProjectSelections: createPersonalProjectSelectionRepository(pool),
    personalConfiguration: createPersonalConfigurationRepository(pool),
    ...createPersonalDeviceArtifactRepository(pool, {
      getEmbeddableSource: (sourceType, sourceId) =>
        repository.getEmbeddableSource(sourceType, sourceId)
    }),
    ...createPersonalDeviceSyncLocalRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider,
      resolveCapturePolicy: (actor, input, client) =>
        createSettingsRepository(createDb(client)).getEffectiveCapturePolicy(
          actor,
          input
        )
    }),
    ...createPersonalDeviceSyncLifecycleRepository(pool),
    ...createPersonalDeviceSyncRelayRepository(pool),
    ...curatedMemoryRepository,
    ...encryptedPayloadRepository,
    ...localEmbedding,
    ...createMemoryNodeRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider,
      onSourceLifecycleChanged: async (client, actor) => {
        await suppressCuratedMemoryWithoutActiveEvidenceWithClient(
          client,
          actor,
          options.envelopeEncryptionProvider
        );
      }
    }),
    ...createMemoryQuestionRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider,
      encryptedMemoryQuestionSearchBatchSize:
        options.encryptedMemoryQuestionSearchBatchSize
    }),
    ...createMemoryAnswerTaskRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider
    }),
    ...createWorkflowTokenUsageRepository(pool),
    ...createRecallActivityRepository(pool, {
      envelopeEncryptionProvider: options.envelopeEncryptionProvider
    }),
    getConversationRecall: (actor, input) =>
      readConversationRecall(pool, actor, input, {
        embeddingStatus: localEmbedding.getLocalEmbeddingStatus,
        envelopeEncryptionProvider: options.envelopeEncryptionProvider,
        async decryptText(owner, reference) {
          return decryptAuthorizedEncryptedFieldPayload(
            pool,
            reference.sourceTable === "memory_nodes"
              ? await resolveMemoryNodeEncryptionProvider(reference.sourceId)
              : options.envelopeEncryptionProvider,
            { ownerUserId: owner.userId, ...reference }
          );
        },
        async decryptMemoryEventText(owner, memoryEventId) {
          const payload = await decryptAuthorizedMemoryEventPayload(
            pool,
            await resolveMemoryEventEncryptionProvider(memoryEventId),
            { ownerUserId: owner.userId, memoryEventId }
          );
          return payload?.content;
        }
      }),

    health: () => checkDatabase(pool),

    async resetConversationPresentation(actor, input) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(
          "select pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`conversation-projection-session:${actor.userId}:${input.sessionId}`]
        );
        await client.query(
          "select pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
          ["conversation-presentation-policy"]
        );
        const presentationPolicyRevision = (
          await loadConversationPresentationPolicySnapshot(client)
        ).revision;
        const session = await client.query<{ id: string }>(
          `select id from sessions
           where id = $2 and owner_user_id = $1 and visibility = 'personal'
             and invalidated_at is null and personal_deleted_at is null
           limit 1`,
          [actor.userId, input.sessionId]
        );
        if (session.rowCount === 0) {
          throw Object.assign(new Error("Session not found or not visible"), {
            statusCode: 404,
            code: "session_not_found"
          });
        }
        const sourceItems = await client.query<{ id: string }>(
          `select id from conversation_items
           where owner_user_id = $1 and visibility = 'personal'
             and session_id = $2 and projection_status <> 'held'
             and memory_excluded_at is null and personal_deleted_at is null
           order by source_sequence asc nulls last, observed_at asc, id asc`,
          [actor.userId, input.sessionId]
        );
        const maxItems = projectionRebuildMaxItems();
        if (sourceItems.rows.length > maxItems) {
          throw Object.assign(
            new Error(
              `Conversation presentation rebuild exceeds the ${maxItems}-item safety limit`
            ),
            { statusCode: 413, code: "presentation_rebuild_too_large" }
          );
        }
        const messages = await client.query<{ id: string }>(
          `update messages
             set invalidated_at = coalesce(invalidated_at, now()),
                 invalidation_reason = 'presentation_policy_rebuild'
           where owner_user_id = $1 and visibility = 'personal'
             and session_id = $2 and invalidated_at is null
           returning id`,
          [actor.userId, input.sessionId]
        );
        const toolEvents = await client.query<{ id: string }>(
          `update tool_events
             set invalidated_at = coalesce(invalidated_at, now()),
                 invalidation_reason = 'presentation_policy_rebuild'
           where owner_user_id = $1 and visibility = 'personal'
             and session_id = $2 and invalidated_at is null
           returning id`,
          [actor.userId, input.sessionId]
        );
        await client.query("commit");
        return {
          conversationItemIds: sourceItems.rows.map((row) => row.id),
          invalidatedMessageIds: messages.rows.map((row) => row.id),
          invalidatedToolEventIds: toolEvents.rows.map((row) => row.id),
          presentationPolicyRevision
        };
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },

    async resetConversationProjection(actor, input) {
      const client = await pool.connect();
      let invalidatedMemoryEventIds: string[];
      let conversationItemIds: string[];
      let projectionPolicyRevision: number;
      try {
        await client.query("begin");
        await client.query(
          "select pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`conversation-projection-session:${actor.userId}:${input.sessionId}`]
        );
        await client.query(
          "select pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
          ["conversation-projection-policy"]
        );
        projectionPolicyRevision = (
          await loadConversationProjectionPolicyRules(client)
        ).revision;
        const session = await client.query<{ id: string }>(
          `
            select id
            from sessions
            where id = $2
              and owner_user_id = $1
              and visibility = 'personal'
              and invalidated_at is null
              and personal_deleted_at is null
            limit 1
          `,
          [actor.userId, input.sessionId]
        );
        if (session.rowCount === 0) {
          throw Object.assign(new Error("Session not found or not visible"), {
            statusCode: 404,
            code: "session_not_found"
          });
        }
        const sourceCount = await client.query<{ count: number }>(
          `
            select count(*)::int as count
            from conversation_items
            where owner_user_id = $1
              and visibility = 'personal'
              and session_id = $2
              and memory_excluded_at is null
              and personal_deleted_at is null
          `,
          [actor.userId, input.sessionId]
        );
        const maxItems = projectionRebuildMaxItems();
        if ((sourceCount.rows[0]?.count ?? 0) > maxItems) {
          throw Object.assign(
            new Error(
              `Conversation projection rebuild exceeds the ${maxItems}-item safety limit`
            ),
            { statusCode: 413, code: "projection_rebuild_too_large" }
          );
        }

        const memoryEvents = await client.query<{ id: string }>(
          `
            update memory_events
            set invalidated_at = coalesce(invalidated_at, now()),
                invalidation_reason = 'projection_policy_rebuild',
                updated_at = now()
            where owner_user_id = $1
              and visibility = 'personal'
              and session_id = $2
              and personal_deleted_at is null
              and exists (
                select 1
                from memory_event_sources mes
                join conversation_items ci
                  on ci.id = mes.conversation_item_id
                where mes.memory_event_id = memory_events.id
                  and ci.owner_user_id = $1
                  and ci.visibility = 'personal'
                  and ci.session_id = $2
              )
            returning id
          `,
          [actor.userId, input.sessionId]
        );
        invalidatedMemoryEventIds = memoryEvents.rows.map((row) => row.id);

        const activeRebuildJobs = await client.query<{
          id: string;
          status: string;
        }>(
          `
            select id, status
            from semantic_memory_rebuild_jobs
            where owner_user_id = $1
              and visibility = 'personal'
              and memory_event_id = any($2::uuid[])
              and status in ('pending', 'processing')
            for update
          `,
          [actor.userId, invalidatedMemoryEventIds]
        );
        if (activeRebuildJobs.rows.some((job) => job.status === "processing")) {
          throw Object.assign(
            new Error(
              "Conversation projection cannot rebuild while semantic memory repair is active"
            ),
            { statusCode: 409, code: "semantic_rebuild_in_progress" }
          );
        }
        await client.query(
          `
            delete from semantic_memory_rebuild_jobs
            where owner_user_id = $1
              and visibility = 'personal'
              and memory_event_id = any($2::uuid[])
              and status = 'pending'
          `,
          [actor.userId, invalidatedMemoryEventIds]
        );
        const rawItems = await client.query<{ id: string }>(
          `
            update conversation_items
            set projection_status = 'pending',
                projection_version = null,
                projection_policy_revision = $3,
                projection_error = null,
                projected_at = null
            where owner_user_id = $1
              and visibility = 'personal'
              and session_id = $2
              and projection_status <> 'held'
              and memory_excluded_at is null
              and personal_deleted_at is null
            returning id
          `,
          [actor.userId, input.sessionId, projectionPolicyRevision]
        );
        conversationItemIds = rawItems.rows.map((row) => row.id);
        await invalidateDerivedMemoryForMemoryEvents(
          client,
          invalidatedMemoryEventIds,
          "projection_policy_rebuild"
        );
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
      return {
        conversationItemIds,
        invalidatedMemoryEventIds,
        projectionPolicyRevision
      };
    },

    async projectPendingConversationItems(actor, input = {}) {
      const conversationItemIds = input.conversationItemIds ?? null;
      const presentationOnly = input.presentationOnly === true;
      const visibility = input.visibility ?? null;
      const workClass = input.workClass ?? null;
      const maxBytes = input.maxBytes ?? null;
      const deadlineAt = historicalBatch
        ? historicalBatch.deadlineAt
        : input.maxRuntimeMs
          ? Date.now() + input.maxRuntimeMs
          : null;
      if (conversationItemIds && conversationItemIds.length === 0) {
        return {
          rawItemsScanned: 0,
          rawItemsProjected: 0,
          rawItemsWaitingForAgentSeal: 0,
          messagesCreated: 0,
          toolEventsCreated: 0,
          memoryEventsCreated: 0,
          tokenUsageRowsCreated: 0,
          memoryEventIds: [],
          memoryEventScopes: []
        };
      }
      if (presentationOnly && !conversationItemIds) {
        throw new Error(
          "Presentation-only projection requires explicit conversation item ids"
        );
      }
      const limit = Math.min(
        Math.max(input.limit ?? conversationItemIds?.length ?? 100, 1),
        1000
      );
      const result: ConversationProjectionResult = {
        rawItemsScanned: 0,
        rawItemsProjected: 0,
        rawItemsWaitingForAgentSeal: 0,
        messagesCreated: 0,
        toolEventsCreated: 0,
        memoryEventsCreated: 0,
        tokenUsageRowsCreated: 0,
        memoryEventIds: [],
        memoryEventScopes: []
      };
      const suppressPlaintextDisplayPayloads =
        managedCloudPlaintextMemoryPayloadsDisabled();
      if (
        suppressPlaintextDisplayPayloads &&
        !options.envelopeEncryptionProvider
      ) {
        throw new Error(
          "Envelope encryption provider is required when plaintext display row storage is disabled"
        );
      }
      if (!historicalBatch && !presentationOnly && !conversationItemIds) {
        await pool.query(
          `
            update conversation_items ci
            set projection_status = 'pending',
                projection_error = null,
                projected_at = null
            where ci.owner_user_id = $1
              and ci.projection_status = 'held'
              and ci.external_turn_id is not null
              and ci.personal_deleted_at is null
              and exists (
                select 1
                from conversation_items terminal
                join conversation_item_observations terminal_observation
                  on terminal_observation.conversation_item_id = terminal.id
                 and terminal_observation.owner_user_id = terminal.owner_user_id
                 and terminal_observation.visibility = terminal.visibility
                 and terminal_observation.session_id = terminal.session_id
                where terminal.owner_user_id = ci.owner_user_id
                  and terminal.visibility = ci.visibility
                  and terminal.session_id = ci.session_id
                  and terminal.external_turn_id = ci.external_turn_id
                  and terminal.personal_deleted_at is null
                  and terminal_observation.source_adapter_version = 'codex-transcript-v1'
                  and terminal_observation.source_transport = 'transcript'
                  and terminal_observation.observation_kind = 'reconciliation'
                  and terminal_observation.ingestion_status = 'persisted'
                  and terminal_observation.source_event_type in ('task_complete', 'turn_aborted')
                  and terminal_observation.source_line_number is not null
                  and terminal_observation.observation_component = 'control'
                  and terminal_observation.canonical_stable_item_id =
                    'turn:' || ci.external_turn_id || ':completed'
              )
          `,
          [actor.userId]
        );
        if (workClass === "historical_import_backfill") {
          const client = await pool.connect();
          let discard = false;
          try {
            await client.query("begin");
            // Correction takes this lock exclusively, then updates raw rows
            // before their counters. A page can take those locks in reverse.
            await client.query(
              "select pg_advisory_xact_lock_shared(hashtextextended('approval-activity-remediation',0))"
            );
            const repository = buildMemorySourceRepository(
              createSavepointPool(client, "historical_projection"),
              options,
              { deadlineAt },
              historicalCounts
            );
            const projected = await repository.projectPendingConversationItems(
              actor,
              input
            );
            const committed = await client.query("commit");
            if (committed.command !== "COMMIT") {
              throw new Error(
                "Historical Projection transaction did not commit"
              );
            }
            return projected;
          } catch (error) {
            try {
              await client.query("rollback");
            } catch (rollbackError) {
              discard = true;
              throw rollbackError;
            }
            // Reselect after rollback; the ordinary path isolates individual errors.
            throwIfProjectionInterrupted(error);
            if (!(error instanceof RetryProjectionItems)) throw error;
          } finally {
            client.release(discard);
          }
        }
      }
      const selectRows = (usePrefix: boolean) =>
        pool.query<
          ConversationProjectionRawRow & {
            selection_unit_id: string;
            selection_unit_seal_parked: boolean;
            previously_failed: boolean;
          }
        >(
          `
        with ${usePrefix ? historicalSessionPrefixSql : ""}
        pending_items as (
          -- Rank units with only their ordering and budget fields. Load the
          -- payloads from the same statement snapshot after admission.
          select
            ci.id, ci.visibility, ci.session_id, ci.source_sequence,
            ci.projection_work_class, ci.agent_seal_waiting_at,
            -- Native Pi links each entry to its parent. That parent changes
            -- after every tool exchange, even within the same User turn.
            (ci.source_adapter_version = 'pi-session-v1'
              and ci.metadata ? 'piEntryId'
              and coalesce(s.metadata ->> 'managedConversation', 'false') <> 'true')
              as pi_entry_chain,
            case when $6::bigint is not null then
              octet_length(ci.raw_json::text)
              + octet_length(coalesce(ci.raw_text, ''))
              + octet_length(coalesce(ci.transport_chunk_text, ''))
            else 0 end as payload_bytes,
            coalesce(ci.session_id::text, ci.external_session_id, 'sessionless') as boundary_session,
            coalesce(ci.turn_id::text, ci.external_turn_id, 'turnless') as boundary_turn,
            coalesce(ci.external_thread_id, 'threadless') as boundary_thread,
            coalesce(
              case when ci.metadata ->> 'projectId' = ci.session_id::text then null else ci.metadata ->> 'projectId' end,
              s.project_override_id,
              s.automatic_project_id,
              s.metadata ->> 'projectId',
              s.cwd,
              'unknown-project'
            ) as boundary_project,
            coalesce(ci.event_time, ci.observed_at) as boundary_order_at,
            ci.import_observed_at,
            ${turnCompleteSignalSql("ci")} as is_turn_complete_signal
          from conversation_items ci
          left join sessions s on s.id = ci.session_id
          where (
              ($7::boolean = true and ci.id = any($3::uuid[]))
              or ($7::boolean = false and ci.projection_status in ('pending', 'error'))
            )
            and ci.memory_excluded_at is null
            and ci.personal_deleted_at is null
            and not exists (
              select 1
              from encrypted_field_payloads encrypted_source
              where encrypted_source.source_table = 'conversation_items'
                and encrypted_source.source_id = ci.id
                and encrypted_source.encryption_scope = 'owner_private_replica'
                and encrypted_source.invalidated_at is null
            )
            and (
              ci.session_id is null
              or (
                s.id is not null
                and s.invalidated_at is null
                and s.personal_deleted_at is null
              )
            )
            and ($4::visibility_scope is null or ci.visibility = $4)
            and ($5::text is null or ci.projection_work_class = $5)
            and (
              ci.logical_source_id is null
              or not exists (
                select 1
                from conversation_items higher_priority_chunk
                where higher_priority_chunk.owner_user_id = ci.owner_user_id
                  and higher_priority_chunk.visibility = ci.visibility
                  and higher_priority_chunk.logical_source_id = ci.logical_source_id
                  and higher_priority_chunk.transport_chunk_index = 0
                  and higher_priority_chunk.memory_excluded_at is null
                  and higher_priority_chunk.personal_deleted_at is null
                  and higher_priority_chunk.canonical_source_priority > ci.canonical_source_priority
              )
            )
            and ci.owner_user_id = $1
            ${usePrefix ? historicalSessionFilterSql : ""}
            and pds_session_recall_ready(ci.session_id)
        ), pending_historical_sessions as (
          select distinct session_id, visibility
          from pending_items
          where projection_work_class = 'historical_import_backfill'
            and session_id is not null
        ), historical_admissions as (
          -- The first page still sets priority after Projection processes it.
          select pending.session_id, pending.visibility, first_history.first_admission_at
          from pending_historical_sessions pending
          cross join lateral (
            select history.import_observed_at as first_admission_at
            from conversation_items history
            where history.session_id = pending.session_id
              and history.visibility = pending.visibility
              and history.owner_user_id = $1
              and history.import_observed_at is not null
              and history.memory_excluded_at is null
              and history.personal_deleted_at is null
            order by history.import_observed_at
            limit 1
          ) first_history
        ), ordered_items as (
          select
            pending_items.*,
            case when projection_work_class = 'historical_import_backfill'
              then coalesce(historical_admissions.first_admission_at, min(import_observed_at) over (
                partition by boundary_session, boundary_thread,
                  boundary_project, projection_work_class
              ))
            end as historical_admission_at,
            coalesce(sum(is_turn_complete_signal::integer) over (
              partition by boundary_session, boundary_thread,
                boundary_project, projection_work_class
              order by boundary_order_at asc, source_sequence asc nulls last, id asc
              rows between unbounded preceding and 1 preceding
            ), 0) as completed_scope_segment
          from pending_items
          left join historical_admissions using (session_id, visibility)
        ), scoped_items as (
          select
            *,
            bool_or(
              is_turn_complete_signal
              -- Admit the whole Pi segment with its terminal record. Splitting
              -- it by parent can process the seal before earlier tool blocks.
              and pi_entry_chain is not true
              and ($3::uuid[] is null or id = any($3::uuid[]))
            ) over (
              partition by boundary_session, boundary_thread,
                boundary_project, projection_work_class, boundary_turn
            ) as turn_has_selected_turn_complete_signal,
            bool_or(
              is_turn_complete_signal
              and ($3::uuid[] is null or id = any($3::uuid[]))
            ) over (
              partition by boundary_session, boundary_thread,
                boundary_project, projection_work_class,
                completed_scope_segment
            ) as segment_has_selected_turn_complete_signal
          from ordered_items
        ), unit_items as (
          select
            *,
            case
              when boundary_turn <> 'turnless'
                and turn_has_selected_turn_complete_signal
                then 'completed_turn'
              when segment_has_selected_turn_complete_signal
                then 'completed_scope'
              else 'turn'
            end as selection_unit_kind,
            case
              when boundary_turn <> 'turnless'
                and turn_has_selected_turn_complete_signal
                then null
              when segment_has_selected_turn_complete_signal
              then completed_scope_segment
              else null
            end as selection_unit_segment,
            case
              when boundary_turn <> 'turnless'
                and turn_has_selected_turn_complete_signal
                then boundary_turn
              when segment_has_selected_turn_complete_signal
                then null
              else boundary_turn
            end as selection_unit_turn
          from scoped_items
        ), selected_units as (
          select
            boundary_session,
            selection_unit_kind,
            selection_unit_segment,
            selection_unit_turn,
            boundary_thread,
            boundary_project,
            projection_work_class,
            min(historical_admission_at) as historical_admission_at,
            min(boundary_order_at) as oldest_at,
            min(source_sequence) as first_source_sequence,
            min(id::text) as oldest_id,
            count(*) as row_count,
            -- An earlier pass left every row waiting for an agent seal, and
            -- nothing has arrived since.
            bool_and(agent_seal_waiting_at is not null) as seal_parked,
            sum(payload_bytes) as byte_count
          from unit_items
          group by
            boundary_session,
            selection_unit_kind,
            selection_unit_segment,
            selection_unit_turn,
            boundary_thread,
            boundary_project,
            projection_work_class
          having $3::uuid[] is null or bool_or(id = any($3::uuid[]))
        ), ranked_units as (
          select
            *,
            row_number() over projection_order as unit_number,
            sum(case when seal_parked then 0 else 1 end)
              over projection_order as actionable_number,
            sum(row_count) over projection_order as selected_row_count,
            sum(byte_count) over projection_order as selected_byte_count
          from selected_units
          window projection_order as (
            order by
              case projection_work_class
                when 'live_capture_projection' then 0
                else 1
              end,
              historical_admission_at asc nulls last,
              oldest_at asc,
              -- Source positions are local to a transcript scope.
              case when projection_work_class = 'historical_import_backfill'
                then boundary_session end asc,
              case when projection_work_class = 'historical_import_backfill'
                then boundary_thread end asc,
              case when projection_work_class = 'historical_import_backfill'
                then boundary_project end asc,
              case when projection_work_class = 'historical_import_backfill'
                then first_source_sequence end asc nulls last,
              oldest_id asc
          )
        ), first_actionable_unit as materialized (
          select * from ranked_units
          where not seal_parked and actionable_number = 1
        ), admitted_units as (
          -- Units are atomic, so the oldest unit is admitted alone even when it
          -- exceeds the caps; otherwise it would block every later unit. A
          -- unit still waiting for an agent seal makes no progress, so the
          -- first unit that can progress is admitted on the same terms. Bring
          -- along earlier waiting units in its scope so a new prompt can seal
          -- them before it is marked projected.
          select *
          from ranked_units
          where unit_number = 1
            or exists (
              select 1 from first_actionable_unit first
              where ranked_units.unit_number <= first.unit_number
                and ranked_units.boundary_session = first.boundary_session
                and ranked_units.boundary_thread = first.boundary_thread
                and ranked_units.boundary_project = first.boundary_project
                and ranked_units.projection_work_class = first.projection_work_class
            )
            or (
              (
                ($5::text = 'historical_import_backfill' and selected_row_count <= $2)
                or
                ($5::text is distinct from 'historical_import_backfill' and unit_number <= $2)
              )
              and ($6::bigint is null or selected_byte_count <= $6)
            )
        )
        select
          'conversation_items'::text as projection_source_table,
          -- Read the cursor in the same snapshot as the admitted items. A
          -- concurrent final batch must not make a partial turn look complete.
          case when ci.projection_work_class = 'historical_import_backfill' then
            (ci.session_id, ci.metadata ->> 'historicalImportSourceId') in (
              select artifact.session_id, source.id::text
              from historical_import_sources source
              join conversation_source_artifacts artifact
                on artifact.id = source.artifact_id and artifact.owner_user_id = source.owner_user_id
              left join conversation_source_consumer_cursors historical
                on historical.artifact_id = artifact.id and historical.consumer_kind = 'canonical_historical'
              where source.owner_user_id = $1 and source.state in ('importing', 'paused')
                and coalesce(historical.source_offset, artifact.journal_start_offset) < artifact.live_start_offset
            )
          else false end as historical_prefix_open,
          ci.id, ci.owner_user_id, ci.visibility, ci.session_id,
          ci.turn_id, ci.source_kind, ci.source_adapter_version,
          ci.source_transport, ci.external_session_id, ci.external_thread_id,
          ci.external_turn_id, ci.external_item_id, ci.source_record_type,
          ci.source_event_type, ci.source_sequence,
          ci.event_time, ci.raw_json, ci.raw_text, ci.logical_source_id,
          ci.transport_chunk_index, ci.transport_chunk_count,
          ci.transport_chunk_text, ci.transport_chunk_encoding,
          ci.source_hash, ci.idempotency_key, ci.canonical_item_key,
          ci.projection_work_class, ci.metadata, ci.observed_at,
          ci.canonical_source_priority, ci.projection_policy_revision,
          coalesce(
            s.project_override_id,
            s.automatic_project_id,
            s.metadata ->> 'projectId',
            s.cwd
          ) as session_project_id,
          s.cwd as session_cwd,
          s.metadata as session_metadata,
          ci.projection_status = 'error' as previously_failed,
          au.oldest_id as selection_unit_id,
          au.seal_parked as selection_unit_seal_parked
        from unit_items pi
        join admitted_units au
          on au.boundary_session = pi.boundary_session
          and au.selection_unit_kind = pi.selection_unit_kind
          and au.selection_unit_segment is not distinct from pi.selection_unit_segment
          and au.selection_unit_turn is not distinct from pi.selection_unit_turn
          and au.boundary_thread = pi.boundary_thread
          and au.boundary_project = pi.boundary_project
          and au.projection_work_class = pi.projection_work_class
        join conversation_items ci on ci.id = pi.id
        left join sessions s on s.id = ci.session_id
        where (ci.transport_chunk_count = 1 or ci.transport_chunk_index = 0)
          ${usePrefix ? historicalPrefixSufficientSql : ""}
        order by
          au.unit_number asc,
          pi.is_turn_complete_signal asc,
          pi.source_sequence asc nulls last,
          pi.boundary_order_at asc,
          -- A native record can contain visible text and several tool blocks.
          -- Use their numeric position instead of random row IDs to break ties.
          ci.metadata -> 'transcriptBlockIndex' asc nulls first,
          case ci.metadata ->> 'canonicalConversationItemKind'
            when 'tool_call' then 0
            when 'tool_result' then 1
            else 0
          end asc,
          pi.id asc
      `,
          [
            actor.userId,
            limit,
            conversationItemIds,
            visibility,
            workClass,
            maxBytes,
            presentationOnly
          ]
        );

      // Later sessions cannot fit after a full prefix, except for the
      // first actionable unit when everything before it is parked. Discard
      // an inconclusive result entirely; never combine two snapshots.
      const usePrefix =
        workClass === "historical_import_backfill" && !conversationItemIds;
      let rows = await selectRows(usePrefix);
      if (usePrefix && rows.rows.length === 0) {
        rows = await selectRows(false);
      }
      // Do not spend the same deadline twice on a known failure every pass.
      // Reselect through the isolated path before attempting any item writes.
      if (historicalBatch && rows.rows.some((row) => row.previously_failed)) {
        throw new RetryProjectionItems(
          "Retry previously failed items individually"
        );
      }
      const projectionCoordinatorClient = await pool.connect();
      const projectionSessionLockKeys = uniqueOrderedStrings(
        rows.rows.flatMap((row) =>
          row.session_id
            ? [
                `conversation-projection-session:${row.owner_user_id ?? "anonymous"}:${row.session_id}`
              ]
            : []
        )
      ).sort();
      const projectionItemLockKeys = uniqueOrderedStrings(
        rows.rows.map(
          (row) =>
            `conversation-item:${row.owner_user_id ?? "anonymous"}:${row.visibility}:${row.canonical_item_key}`
        )
      ).sort();
      const projectionResourceLockKeys = [
        ...projectionSessionLockKeys,
        ...projectionItemLockKeys
      ];
      const acquiredProjectionResourceLocks: string[] = [];
      const projectionPolicyLockKey = "conversation-projection-policy";
      const presentationPolicyLockKey = "conversation-presentation-policy";
      let projectionPolicyLockAcquired = false;
      let presentationPolicyLockAcquired = false;
      try {
        if (historicalBatch) {
          // Retain both resource and policy locks until the outer commit.
          await projectionCoordinatorClient.query(
            `select pg_advisory_xact_lock(hashtextextended(lock_key, 0))
             from unnest($1::text[]) with ordinality as locks(lock_key, ord)
             order by ord`,
            [projectionResourceLockKeys]
          );
          for (const key of [
            projectionPolicyLockKey,
            presentationPolicyLockKey
          ]) {
            await projectionCoordinatorClient.query(
              "select pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
              [key]
            );
          }
        } else {
          for (const lockKey of projectionResourceLockKeys) {
            await projectionCoordinatorClient.query(
              "select pg_advisory_lock(hashtextextended($1, 0))",
              [lockKey]
            );
            acquiredProjectionResourceLocks.push(lockKey);
          }
          await projectionCoordinatorClient.query(
            "select pg_advisory_lock_shared(hashtextextended($1, 0))",
            [projectionPolicyLockKey]
          );
          projectionPolicyLockAcquired = true;
          await projectionCoordinatorClient.query(
            "select pg_advisory_lock_shared(hashtextextended($1, 0))",
            [presentationPolicyLockKey]
          );
          presentationPolicyLockAcquired = true;
        }
        const projectionPolicySnapshot =
          await loadConversationProjectionPolicyRules(
            projectionCoordinatorClient
          );
        const projectionRules = projectionPolicySnapshot.rules;
        const presentationPolicySnapshot =
          await loadConversationPresentationPolicySnapshot(
            projectionCoordinatorClient
          );
        if (
          input.expectedPresentationPolicyRevision !== undefined &&
          presentationPolicySnapshot.revision !==
            input.expectedPresentationPolicyRevision
        ) {
          throw Object.assign(
            new Error(
              "Presentation Policy changed after this rebuild was prepared"
            ),
            { statusCode: 409, code: "presentation_policy_changed" }
          );
        }
        if (
          !presentationOnly &&
          rows.rows.some(
            (row) =>
              row.projection_policy_revision !== null &&
              Number(row.projection_policy_revision) !==
                projectionPolicySnapshot.revision
          )
        ) {
          throw Object.assign(
            new Error(
              "Projection Policy changed after this conversation rebuild was prepared"
            ),
            { statusCode: 409, code: "projection_policy_changed" }
          );
        }

        const pendingEvents: {
          input: EventWriteInput;
          record: (id: string) => Promise<void>;
        }[] = [];
        const flushEvents = async () => {
          if (!pendingEvents.length) return;
          try {
            const writes = pendingEvents.map(({ input }) =>
              prepareEvent(actor, input)
            );
            const rows = await pool.query<
              MemoryEventRow & { idempotency_key: string }
            >({
              name: "koed_projection_events_" + writes.length,
              text: historicalEventSql(writes.length),
              values: [
                DERIVED_SOURCE_ROLE,
                ...writes.flatMap((write) => [
                  ...write.upsertMemoryEventParams,
                  write.rawConversationItemIds
                ])
              ]
            });
            const byKey = new Map(
              rows.rows.map((row) => [row.idempotency_key, row])
            );
            // RETURNING has no ordering guarantee. Only use actual inserted IDs.
            for (const [i, { input, record }] of pendingEvents.entries()) {
              const write = writes[i];
              const key = input.idempotencyKey;
              if (!key || !write)
                throw new Error("Missing historical Memory Event key");
              const row = byKey.get(key);
              if (!row) {
                // Refresh only the replayed event, including visibility checks,
                // invalidation and evidence links, within this transaction.
                const existing = await writeMemoryEvent(actor, input, write);
                await record(existing.id);
                continue;
              }
              byKey.delete(key);
              await write.persistMemoryEventEncryptedPayload(
                row,
                write.payload
              );
              await applyProvisionalCapturedSessionTitle(pool, {
                ownerUserId: actor.userId,
                sessionId: row.session_id,
                actor: input.actor,
                content: input.content,
                metadata: input.metadata
              });
              await record(row.id);
            }
            pendingEvents.length = 0;
          } catch (error) {
            throw new RetryProjectionItems("Retry historical events", {
              cause: error
            });
          }
        };
        const projectedStatusSourceIds = new Set<string>();
        // Only plain historical rows can wait until the end of the pass.
        // Logical chunks need immediate supersession before the next freshness check.
        const batchStatuses =
          historicalBatch !== undefined &&
          workClass === "historical_import_backfill" &&
          !conversationItemIds &&
          rows.rows.every((row) => row.logical_source_id === null);
        const writeProjected = async (pendingIds: string[]) => {
          await pool.query(
            `
          update conversation_items
          set projection_status = 'projected',
              projection_version = $2,
              projection_policy_revision = $3,
              projection_error = null,
              projected_at = now(),
              agent_seal_waiting_at = null
          where id = any($1::uuid[])
        `,
            [
              pendingIds,
              CURRENT_CONVERSATION_PROJECTION_VERSION,
              projectionPolicySnapshot.revision
            ]
          );
        };
        const markProjected = async (sourceIds: string[]) => {
          const pendingIds = sourceIds.filter(
            (sourceId) => !projectedStatusSourceIds.has(sourceId)
          );
          if (pendingIds.length === 0) {
            return;
          }
          if (batchStatuses) {
            for (const id of pendingIds) projectedStatusSourceIds.add(id);
            return;
          }
          await writeProjected(pendingIds);
          const superseded = await pool.query<{ id: string }>(
            `
            with projected_groups as (
              select logical_source_id, max(canonical_source_priority) as priority
              from conversation_items
              where id = any($1::uuid[])
                and logical_source_id is not null
              group by logical_source_id
            )
            update conversation_items superseded
            set projection_status = 'projected',
                projection_version = $2,
                projection_policy_revision = $4,
                projection_error = null,
                projected_at = now()
            from projected_groups selected
            where superseded.owner_user_id = $3
              and superseded.visibility = 'personal'
              and superseded.logical_source_id = selected.logical_source_id
              and superseded.canonical_source_priority < selected.priority
              and superseded.projection_status in ('pending', 'error')
            returning superseded.id
          `,
            [
              pendingIds,
              CURRENT_CONVERSATION_PROJECTION_VERSION,
              actor.userId,
              projectionPolicySnapshot.revision
            ]
          );
          for (const sourceId of pendingIds) {
            projectedStatusSourceIds.add(sourceId);
          }
          result.rawItemsProjected +=
            pendingIds.length + superseded.rows.length;
        };

        const markProjectionError = async (
          sourceIds: string[],
          error: unknown
        ) => {
          if (workClass === "historical_import_backfill")
            throwIfProjectionInterrupted(error);
          if (historicalBatch)
            throw new RetryProjectionItems("Retry individual items", {
              cause: error
            });
          const pendingIds = sourceIds.filter(
            (sourceId) => !projectedStatusSourceIds.has(sourceId)
          );
          if (pendingIds.length === 0) {
            return;
          }
          await pool.query(
            `
          update conversation_items
          set projection_status = 'error',
              projection_error = $2,
              agent_seal_waiting_at = null
          where id = any($1::uuid[])
        `,
            [pendingIds, error instanceof Error ? error.message : String(error)]
          );
        };

        const runDisplayRowUpsert = async <T extends { id: string }>(
          statement: "koed_projection_message" | "koed_projection_tool",
          sql: string,
          params: unknown[],
          persistEncryptedFields: (
            client: pg.Pool | pg.PoolClient,
            row: T
          ) => Promise<void>
        ): Promise<pg.QueryResult<T>> => {
          if (!suppressPlaintextDisplayPayloads) {
            return historicalBatch
              ? pool.query<T>({ name: statement, text: sql, values: params })
              : pool.query<T>(sql, params);
          }
          const client = await pool.connect();
          try {
            await client.query("begin");
            const upserted = await client.query<T>(sql, params);
            for (const row of upserted.rows) {
              await persistEncryptedFields(client, row);
            }
            await client.query("commit");
            return upserted;
          } catch (error) {
            await client.query("rollback");
            throw error;
          } finally {
            client.release();
          }
        };

        const pendingMessages:
          | { values: unknown[]; persist: () => Promise<void> }[]
          | null =
          historicalBatch && !suppressPlaintextDisplayPayloads ? [] : null;
        const flushMessages = async () => {
          if (!pendingMessages?.length) return;
          const values: unknown[] = [];
          const tuples = pendingMessages.map(
            (message) =>
              "(" +
              message.values
                .map((value) => "$" + values.push(value))
                .join(",") +
              ")"
          );
          try {
            await pool.query("savepoint historical_messages");
            const inserted = await pool.query(
              `insert into messages (
                session_id, turn_id, owner_user_id, visibility,
                role, content, content_json, source_runtime, capture_method,
                transcript_item_id, idempotency_key, source_hash, token_count,
                source_event_time, captured_at, recall_eligible, projection_policy_key,
                projection_policy_revision, presentation_policy_key,
                presentation_policy_revision, presentation_mode, presentation_renderer
              ) values ${tuples.join(",")} on conflict do nothing`,
              values
            );
            if (inserted.rowCount === pendingMessages.length) {
              result.messagesCreated += inserted.rowCount;
            } else {
              // A replay may match by more than one identity. Keep ordered upserts.
              await pool.query("rollback to savepoint historical_messages");
              for (const message of pendingMessages) await message.persist();
            }
            await pool.query("release savepoint historical_messages");
            pendingMessages.length = 0;
          } catch (error) {
            throw new RetryProjectionItems("Retry historical message writes", {
              cause: error
            });
          }
        };
        const pendingUsage: WorkflowTokenUsageInput[] = [];
        const recordUsage = async (
          owner: ActorContext,
          input: WorkflowTokenUsageInput
        ) => {
          if (!historicalBatch) {
            await this.recordWorkflowTokenUsage(owner, input);
            return;
          }
          // Isolate malformed counters before doing work for later items.
          for (const value of [
            input.modelContextWindow,
            input.inputTokens,
            input.cachedInputTokens,
            input.outputTokens,
            input.reasoningOutputTokens,
            input.totalTokens
          ]) {
            if (
              value != null &&
              (!Number.isInteger(value) ||
                value < -2_147_483_648 ||
                value > 2_147_483_647)
            ) {
              throw new RangeError("Token usage must fit a PostgreSQL integer");
            }
          }
          pendingUsage.push(input);
        };
        const processedSourceIdentities = new Set<string>();
        const pendingToolNames: LinkedToolName[] = [];
        const pendingTools:
          | { row: ToolDisplayWrite; persist: () => Promise<void> }[]
          | null =
          historicalBatch && !suppressPlaintextDisplayPayloads ? [] : null;
        const candidates: ConversationProjectionCandidate[] = [];
        for (const sourceRow of rows.rows) {
          result.rawItemsScanned += 1;
          let sourceIds = [sourceRow.id];
          try {
            const hydratedSourceRow = await hydrateConversationProjectionRow(
              pool,
              options.envelopeEncryptionProvider,
              sourceRow
            );
            const logicalItem = await loadLogicalConversationProjectionItem(
              pool,
              options.envelopeEncryptionProvider,
              hydratedSourceRow
            );
            if (processedSourceIdentities.has(logicalItem.sourceIdentity)) {
              continue;
            }
            processedSourceIdentities.add(logicalItem.sourceIdentity);
            const row = logicalItem.row;
            sourceIds = logicalItem.sourceIds;
            const content = conversationItemContent(row);
            const actorType = actorFromConversationItem(row);
            const messageRole = messageRoleForActor(actorType);
            const tokenUsage = appServerTokenUsageFromRaw(row.raw_json);
            const transcriptTokenUsage = tokenUsage
              ? null
              : (assistantTranscriptUsage(row) ??
                transcriptTokenUsageFromRaw(row.raw_json));
            const projectionMetadata = canonicalProjectMetadata({
              metadata: row.metadata,
              sessionMetadata: row.session_metadata,
              sessionId: row.session_id,
              sessionProjectId: row.session_project_id,
              sessionCwd: row.session_cwd
            });
            const projectionPolicy = classifyConversationItemProjection(row, {
              actorType,
              content,
              projectionRules,
              presentationPolicy: presentationPolicySnapshot
            });
            const semanticUnitType =
              content && actorType && projectionPolicy.createMemoryEvent
                ? conversationSemanticUnitTypeForActor(actorType)
                : null;
            const semanticItem: ConversationSemanticProjectionItem | null =
              content && actorType && semanticUnitType
                ? {
                    row,
                    sourceIds,
                    sourceIdentity: logicalItem.sourceIdentity,
                    sourceHash: logicalItem.sourceHash,
                    actorType,
                    content,
                    includeInEmbedding: projectionPolicy.includeInEmbedding,
                    includeInLcm: projectionPolicy.includeInLcm,
                    projectionPolicyKey: projectionPolicy.policyKey,
                    projectionPolicyRevision: projectionPolicySnapshot.revision,
                    projectionMetadata
                  }
                : null;
            const disposition: ConversationProjectionDisposition =
              !semanticItem || !semanticUnitType
                ? "raw_only"
                : semanticUnitType === "agent_turn"
                  ? "waiting_for_agent_seal"
                  : "ready_for_semantic_projection";
            candidates.push({
              logicalItem,
              row,
              sourceIds,
              content,
              actorType,
              messageRole,
              tokenUsage,
              transcriptTokenUsage,
              projectionMetadata,
              projectionPolicy,
              turnCompleteSealReason:
                conversationItemTurnCompleteSealReason(row),
              boundary: conversationProjectionBoundary(row),
              semanticUnitType,
              semanticItem,
              disposition,
              selectionUnitId: sourceRow.selection_unit_id,
              selectionUnitSealParked: sourceRow.selection_unit_seal_parked
            });
          } catch (error) {
            if (presentationOnly) throw error;
            await markProjectionError(sourceIds, error);
          }
        }

        const pendingAgentBundles = new Map<
          string,
          PendingAgentSemanticBundle
        >();
        const pendingSupportingContextsByBoundary = new Map<
          string,
          SupportingContextProjectionItem[]
        >();

        const createSemanticMemoryUnit = async (
          unitType: ConversationSemanticUnitType,
          items: ConversationSemanticProjectionItem[],
          sealedReason: SemanticBundleSealReason
        ) => {
          if (items.length === 0) {
            return;
          }
          const first = items[0]!;
          const model = stringField(first.row.metadata ?? {}, "model");
          const chunks = conversationSemanticUnitChunks(items, {
            estimate: estimateProjectionTokens,
            model,
            maxTokens: projectionMaxTokens(),
            hardMaxTokens: projectionHardMaxTokens()
          });
          const sourceCapturedAt =
            items
              .map((item) => item.row.event_time ?? item.row.observed_at)
              .filter((value): value is Date => value instanceof Date)
              .sort((left, right) => left.getTime() - right.getTime())[0] ??
            undefined;
          const sourceActors = uniqueOrderedStrings(
            items.map((item) => item.actorType)
          );
          const unitActor = conversationSemanticUnitActor(
            unitType,
            sourceActors
          );
          const allSourceIds = uniqueOrderedStrings(
            items.flatMap((item) => item.sourceIds)
          );
          const includeInLcmBySourceIdentity = new Map(
            items.map((item) => [item.sourceIdentity, item.includeInLcm])
          );
          const boundaryKey = conversationSemanticBoundaryKey(first);
          const supportingContexts =
            unitType === "user_turn"
              ? (pendingSupportingContextsByBoundary.get(boundaryKey) ?? [])
              : [];
          if (unitType === "user_turn") {
            pendingSupportingContextsByBoundary.delete(boundaryKey);
          }
          const supportingSourceIds = uniqueOrderedStrings(
            supportingContexts.flatMap((item) => item.sourceIds)
          );
          for (const chunk of chunks) {
            const embeddingContent = conversationSemanticChunkPolicyContent(
              chunk,
              "includeInEmbedding"
            );
            const lcmContent = conversationSemanticChunkPolicyContent(
              chunk,
              "includeInLcm"
            );
            const includeInEmbedding = embeddingContent.trim().length > 0;
            const includeInLcm = chunk.sourceIdentities.some(
              (sourceIdentity) =>
                includeInLcmBySourceIdentity.get(sourceIdentity) === true
            );
            if (
              first.row.visibility === "personal" &&
              !supportingSourceIds.length &&
              items.every(
                (item) => item.row.source_transport === "pds_relay"
              ) &&
              (await hasImportedProjection(projectionCoordinatorClient, {
                first,
                chunk,
                unitType,
                actor: unitActor,
                sealedReason,
                embeddingContent,
                lcmContent,
                includeInEmbedding,
                includeInLcm,
                model
              }))
            )
              continue;
            const unitHash = createHash("sha256")
              .update(
                JSON.stringify({
                  projectionVersion: CURRENT_CONVERSATION_PROJECTION_VERSION,
                  unitType,
                  sourceIdentities: chunk.sourceIdentities,
                  chunkIndex: chunk.chunkIndex
                })
              )
              .digest("hex");
            const contentHash = createHash("sha256")
              .update(
                JSON.stringify({
                  projectionVersion: CURRENT_CONVERSATION_PROJECTION_VERSION,
                  unitType,
                  sourceIdentities: chunk.sourceIdentities,
                  sourceHashes: chunk.sourceHashes,
                  content: chunk.content,
                  embeddingContent,
                  lcmContent,
                  includeInEmbedding,
                  includeInLcm,
                  chunkIndex: chunk.chunkIndex
                })
              )
              .digest("hex");
            const input: EventWriteInput = {
              projectId: canonicalProjectId({
                metadata: first.row.metadata,
                sessionId: first.row.session_id,
                sessionProjectId: first.row.session_project_id,
                sessionCwd: first.row.session_cwd
              }),
              sessionId: first.row.session_id ?? undefined,
              turnId: first.row.turn_id ?? undefined,
              actor: unitActor,
              eventType: "captured",
              rawEventType: unitType,
              content: chunk.content,
              metadata: {
                ...conversationSemanticEventMetadata({
                  first,
                  chunk,
                  allSourceIds,
                  sourceActors,
                  unitType,
                  sealedReason,
                  includeInEmbedding,
                  includeInLcm,
                  embeddingContent,
                  lcmContent,
                  projectionVersion: CURRENT_CONVERSATION_PROJECTION_VERSION,
                  model
                }),
                projectionPolicyKey: first.projectionPolicyKey,
                projectionPolicyRevision: first.projectionPolicyRevision
              },
              visibility: first.row.visibility,
              sourceRuntime: conversationSourceRuntime(
                first.row.source_kind,
                first.row.metadata
              ),
              captureMethod: captureMethodForConversationItem({
                sourceTransport: first.row.source_transport
              }),
              idempotencyKey: `projection:${unitType}:${unitHash}`,
              sourceHash: `projection:${unitType}:${contentHash}`,
              capturedAt: sourceCapturedAt?.toISOString(),
              sourceEventTime: chunk.sourceEventTime?.toISOString(),
              sourceSequence: chunk.sourceSequence ?? undefined,
              tokenModel: model ?? undefined,
              sealReason: sealedReason
            };
            const record = async (eventId: string) => {
              if (supportingSourceIds.length > 0) {
                await linkMemoryEventSources(
                  pool,
                  eventId,
                  supportingSourceIds,
                  SUPPORTING_CONTEXT_SOURCE_ROLE,
                  chunk.sourceIds.length
                );
              }
              const scope = {
                eventId: eventId,
                visibility: first.row.visibility,
                includeInEmbedding,
                includeInLcm,
                workClass: first.row.projection_work_class,
                sourceEventTime: chunk.sourceEventTime?.toISOString() ?? null
              };
              if (!historicalBatch)
                await writeProjectionOutbox(pool, actor.userId, [scope]);
              result.memoryEventsCreated += 1;
              result.memoryEventIds.push(eventId);
              result.memoryEventScopes.push(scope);
            };
            if (historicalBatch) {
              pendingEvents.push({ input, record });
              if (pendingEvents.length === 32) await flushEvents();
            } else {
              const event = await this.createMemoryEvent(
                { userId: actor.userId },
                input
              );
              await record(event.id);
            }
          }
          if (chunks.length > 0 && supportingSourceIds.length > 0)
            await markProjected(supportingSourceIds);
        };

        const flushAgentBundle = async (
          boundaryKey: string,
          sealedReason: SemanticBundleSealReason
        ) => {
          const bundle = pendingAgentBundles.get(boundaryKey);
          if (!bundle || bundle.items.length === 0) {
            pendingAgentBundles.delete(boundaryKey);
            return;
          }
          pendingAgentBundles.delete(boundaryKey);
          const items = bundle.items;
          const sourceIds = uniqueOrderedStrings(
            items.flatMap((item) => item.sourceIds)
          );
          try {
            for (const group of conversationSemanticProjectionGroups(
              "agent_turn",
              items
            )) {
              await createSemanticMemoryUnit(
                group.unitType,
                group.items,
                sealedReason
              );
            }
            await markProjected(sourceIds);
          } catch (error) {
            await markProjectionError(sourceIds, error);
            throw error;
          }
        };

        const flushAgentBundlesForScope = async (
          scopeKey: string,
          sealedReason: SemanticBundleSealReason
        ) => {
          for (const [boundaryKey, bundle] of [...pendingAgentBundles]) {
            const first = bundle.items[0];
            if (
              first &&
              conversationProjectionScopeKey(first.row) === scopeKey
            ) {
              await flushAgentBundle(boundaryKey, sealedReason);
            }
          }
        };

        const incompleteHistory = new Set(
          rows.rows
            .filter((row) => row.historical_prefix_open)
            .map((row) => row.id)
        );
        const pendingAgentLatestActivityTime = (
          bundle: PendingAgentSemanticBundle
        ): Date | null => {
          // Old source timestamps say nothing about the rest of an import.
          if (
            bundle.items.some((item) =>
              item.sourceIds.some((id) => incompleteHistory.has(id))
            )
          )
            return null;
          return (
            bundle.items
              .map((item) => item.row.event_time ?? item.row.observed_at)
              .filter((value): value is Date => value instanceof Date)
              .sort((left, right) => right.getTime() - left.getTime())[0] ??
            null
          );
        };

        const pendingAgentBundleIsStale = (
          bundle: PendingAgentSemanticBundle
        ): boolean => {
          if (bundle.items.length === 0) {
            return false;
          }
          const staleMs = projectionAgentTurnStaleMs();
          const latestActivityTime = pendingAgentLatestActivityTime(bundle);
          if (!latestActivityTime) {
            return false;
          }
          return (
            staleMs <= 0 || Date.now() - latestActivityTime.getTime() >= staleMs
          );
        };

        const flushStaleAgentBundles = async () => {
          for (const [boundaryKey, bundle] of pendingAgentBundles) {
            if (pendingAgentBundleIsStale(bundle)) {
              await flushAgentBundle(boundaryKey, "catch_up_stale");
            }
          }
        };

        const queueAgentSemanticItem = async (
          semanticItem: ConversationSemanticProjectionItem
        ): Promise<AgentSemanticQueueResult> => {
          const boundaryKey = conversationSemanticBoundaryKey(semanticItem);
          const model = stringField(semanticItem.row.metadata ?? {}, "model");
          const itemTokens = estimateProjectionTokens(semanticItem.content, {
            model: model ?? "gpt-5.4-mini"
          });
          const maxTokens = projectionMaxTokens();
          let bundle = pendingAgentBundles.get(boundaryKey);
          if (!bundle) {
            bundle = { items: [] };
            pendingAgentBundles.set(boundaryKey, bundle);
          }

          const candidateTokens =
            bundle.items.length > 0
              ? joinedSemanticContentTokenCount(
                  [
                    ...bundle.items.map((item) => item.content),
                    semanticItem.content
                  ],
                  model,
                  estimateProjectionTokens
                )
              : itemTokens;
          if (bundle.items.length > 0 && candidateTokens > maxTokens) {
            await flushAgentBundle(boundaryKey, "token_limit");
            bundle = { items: [] };
            pendingAgentBundles.set(boundaryKey, bundle);
          }

          if (itemTokens > maxTokens) {
            pendingAgentBundles.set(boundaryKey, {
              items: [semanticItem]
            });
            await flushAgentBundle(boundaryKey, "token_limit");
            return "projected_by_token_limit";
          }

          bundle.items.push(semanticItem);
          return "waiting_for_agent_seal";
        };

        const waitingForAgentSealSourceIds = new Set<string>();
        // A bounded pass must not wait for a busy later unit. Preserve
        // chronological order and never project a partial selection unit.
        const skipLocked = historicalBatch && deadlineAt ? " skip locked" : "";
        const deferFromBlockedUnit = (
          blocked: (candidate: ConversationProjectionCandidate) => boolean
        ) => {
          if (!skipLocked) return;
          const first = candidates.find(blocked);
          if (!first) return;
          const start = candidates.findIndex(
            (candidate) => candidate.selectionUnitId === first.selectionUnitId
          );
          candidates.length = start;
        };
        const readFreshness = (ids: string[], lock: boolean) =>
          projectionCoordinatorClient.query<{
            id: string;
            visibility: string;
            source_hash: string;
            canonical_source_priority: number;
            projection_status: string;
            projection_policy_revision: string | null;
          }>(
            `select id, visibility, source_hash, canonical_source_priority, projection_status,
                projection_policy_revision::text as projection_policy_revision
              from conversation_items
              where id = any($1::uuid[]) and owner_user_id = $2
                and memory_excluded_at is null and personal_deleted_at is null
              order by id ${lock ? "for no key update" + skipLocked : ""}`,
            [ids, actor.userId]
          );
        // PDS publication locks Sessions before their items. Exclusion writes
        // lock items before the backlog trigger updates session counters.
        const selectedSessionIds = () =>
          uniqueOrderedStrings(
            candidates.flatMap(({ row }) =>
              row.session_id ? [row.session_id] : []
            )
          );
        const sessionIds = historicalBatch ? selectedSessionIds() : [];
        if (sessionIds.length) {
          const locked = await projectionCoordinatorClient.query<{
            id: string;
          }>(
            `select id from sessions where id = any($1::uuid[]) order by id for key share${skipLocked}`,
            [sessionIds]
          );
          if (locked.rows.length !== sessionIds.length) {
            const available = new Set(locked.rows.map(({ id }) => id));
            deferFromBlockedUnit(
              ({ row }) =>
                row.session_id !== null && !available.has(row.session_id)
            );
          }
        }
        // Protect every physical source, including transport chunks. Only
        // ordinary items reuse this snapshot for their revision checks.
        const selectedIds = historicalBatch
          ? candidates.flatMap(({ sourceIds }) => sourceIds)
          : [];
        const lockedRows = selectedIds.length
          ? new Map(
              (await readFreshness(selectedIds, true)).rows.map((row) => [
                row.id,
                row
              ])
            )
          : null;
        if (lockedRows) {
          deferFromBlockedUnit(({ sourceIds }) =>
            sourceIds.some((id) => !lockedRows.has(id))
          );
        }
        const counterSessions =
          sessionIds.length > 1 ? selectedSessionIds() : [];
        if (counterSessions.length > 1) {
          await projectionCoordinatorClient.query(
            `select session_id from historical_projection_backlog
             where owner_user_id = $1 and session_id = any($2::uuid[])
             order by session_id, visibility for update`,
            [actor.userId, counterSessions]
          );
        }
        let activeSelectionUnitId: string | null = null;
        // Keep chronological order so we can check parked turns for seals,
        // but give the first actionable historical unit a chance to run.
        let firstActionableUnitId =
          deadlineAt && workClass === "historical_import_backfill"
            ? candidates.find((candidate) => !candidate.selectionUnitSealParked)
                ?.selectionUnitId
            : undefined;

        const visitedSourceIds: string[] = [];
        for (const candidate of candidates) {
          if (
            activeSelectionUnitId !== null &&
            candidate.selectionUnitId !== activeSelectionUnitId &&
            firstActionableUnitId === undefined &&
            deadlineAt
          ) {
            // Pay for the completed segment, including encryption and
            // replay refreshes, before admitting another one.
            if (pendingEvents.length) await flushEvents();
            if (Date.now() >= deadlineAt) break;
          }
          if (skipLocked) visitedSourceIds.push(candidate.row.id);
          activeSelectionUnitId = candidate.selectionUnitId;
          if (activeSelectionUnitId === firstActionableUnitId)
            firstActionableUnitId = undefined;
          const {
            logicalItem,
            row,
            sourceIds,
            content,
            messageRole,
            tokenUsage,
            transcriptTokenUsage,
            projectionPolicy,
            turnCompleteSealReason,
            boundary,
            semanticUnitType,
            semanticItem,
            disposition
          } = candidate;
          try {
            // An exclusion can commit while we wait for the source locks.
            if (lockedRows && sourceIds.some((id) => !lockedRows.has(id)))
              continue;
            const current =
              lockedRows && row.logical_source_id === null
                ? lockedRows.get(row.id)
                : (await readFreshness([row.id], false)).rows[0];
            if (!current || current.visibility !== row.visibility) continue;
            if (
              !presentationOnly &&
              current?.projection_policy_revision !== null &&
              current?.projection_policy_revision !== undefined &&
              Number(current.projection_policy_revision) !==
                projectionPolicySnapshot.revision
            ) {
              throw Object.assign(
                new Error(
                  "Projection Policy changed after this conversation rebuild was prepared"
                ),
                { statusCode: 409, code: "projection_policy_changed" }
              );
            }
            if (
              (!presentationOnly &&
                !["pending", "error"].includes(current.projection_status)) ||
              current.source_hash !== logicalItem.representativeSourceHash ||
              current.canonical_source_priority !==
                (row.canonical_source_priority ?? 0)
            ) {
              continue;
            }
            const ownerUserId = actor.userId;
            const projectionTranscriptItemId =
              projectionTranscriptItemIdFor(row);
            const requiresTranscriptSourceTime =
              row.source_transport === "transcript";
            if (
              requiresTranscriptSourceTime &&
              (projectionPolicy.createMessage ||
                projectionPolicy.createToolEvent) &&
              !row.event_time
            ) {
              throw new Error(
                "Transcript display projection requires source event timestamp"
              );
            }
            if (
              !presentationOnly &&
              projectionPolicy.reason === "ide-client-supporting-context"
            ) {
              if (content) {
                const supportingContext: SupportingContextProjectionItem = {
                  row,
                  sourceIds,
                  content
                };
                pendingSupportingContextsByBoundary.set(boundary.key, [
                  ...(pendingSupportingContextsByBoundary.get(boundary.key) ??
                    []),
                  supportingContext
                ]);
              } else {
                await markProjected(sourceIds);
              }
              continue;
            }

            if (!presentationOnly && tokenUsage) {
              for (const scope of ["last", "total"] as const) {
                const breakdown = tokenUsage[scope];
                if (!breakdown) {
                  continue;
                }
                await recordUsage(
                  { userId: actor.userId },
                  {
                    visibility: row.visibility,
                    workflowType:
                      stringField(row.metadata ?? {}, "workflow") ??
                      "conversation_projection",
                    workflowId:
                      stringField(row.metadata ?? {}, "questionId") ??
                      stringField(row.metadata ?? {}, "nodeId") ??
                      logicalItem.sourceIdentity,
                    sessionId: row.session_id ?? undefined,
                    turnId: row.turn_id ?? undefined,
                    conversationItemId: sourceIds[0],
                    sourceRuntime: conversationSourceRuntime(
                      row.source_kind,
                      row.metadata
                    ),
                    sourceKind: row.source_kind,
                    sourceAdapterVersion: row.source_adapter_version,
                    usageSource:
                      row.source_transport === "transcript"
                        ? "transcript"
                        : "app_server",
                    usageAccuracy:
                      scope === "last"
                        ? "provider_reported"
                        : "provider_replayed",
                    usageKind:
                      scope === "last" ? "turn_delta" : "cumulative_snapshot",
                    connectorClient: row.source_kind,
                    model:
                      stringField(row.metadata ?? {}, "model") ?? undefined,
                    modelContextWindow: tokenUsage.modelContextWindow,
                    usageScope: scope,
                    ...breakdown,
                    metadata: {
                      rawConversationItemId: sourceIds[0],
                      rawConversationItemIds: sourceIds,
                      logicalSourceId: logicalItem.sourceIdentity
                    },
                    idempotencyKey: providerTokenUsageIdempotencyKey({
                      sessionId: row.session_id,
                      turnId: row.turn_id,
                      scope,
                      occurrenceIdentity: logicalItem.sourceIdentity
                    })
                  }
                );
                result.tokenUsageRowsCreated += 1;
              }
            }
            if (!presentationOnly && transcriptTokenUsage) {
              const threadKind =
                stringField(row.metadata ?? {}, "threadKind") ??
                stringField(row.session_metadata ?? {}, "threadKind");
              const workflowType =
                threadKind === "subagent" ? "subagent_turn" : "main_agent_turn";
              await recordUsage(
                { userId: actor.userId },
                {
                  visibility: row.visibility,
                  workflowType,
                  workflowId:
                    stringField(row.metadata ?? {}, "transcriptId") ??
                    row.turn_id ??
                    row.session_id ??
                    logicalItem.sourceIdentity,
                  sessionId: row.session_id ?? undefined,
                  turnId: row.turn_id ?? undefined,
                  conversationItemId: sourceIds[0],
                  sourceRuntime: conversationSourceRuntime(
                    row.source_kind,
                    row.metadata
                  ),
                  sourceKind: row.source_kind,
                  sourceAdapterVersion: row.source_adapter_version,
                  usageSource: "transcript",
                  usageAccuracy: "provider_reported",
                  usageKind: "turn_delta",
                  connectorClient: row.source_kind,
                  model:
                    transcriptTokenUsage.model ??
                    stringField(row.metadata ?? {}, "model") ??
                    undefined,
                  modelContextWindow: transcriptTokenUsage.modelContextWindow,
                  inputTokens: transcriptTokenUsage.inputTokens,
                  cachedInputTokens: transcriptTokenUsage.cachedInputTokens,
                  outputTokens: transcriptTokenUsage.outputTokens,
                  reasoningOutputTokens:
                    transcriptTokenUsage.reasoningOutputTokens,
                  totalTokens: transcriptTokenUsage.totalTokens,
                  usageScope: "last",
                  metadata: {
                    rawConversationItemId: sourceIds[0],
                    rawConversationItemIds: sourceIds,
                    logicalSourceId: logicalItem.sourceIdentity,
                    threadKind: threadKind ?? "conversation",
                    parentThreadId:
                      stringField(row.metadata ?? {}, "parentThreadId") ??
                      stringField(row.session_metadata ?? {}, "parentThreadId"),
                    parentSessionId:
                      stringField(row.metadata ?? {}, "parentSessionId") ??
                      stringField(
                        row.session_metadata ?? {},
                        "parentSessionId"
                      ),
                    sourceLineNumber: row.source_sequence
                  },
                  idempotencyKey: transcriptTokenUsage.occurrence
                    ? `token:response:${row.session_id}:${transcriptTokenUsage.occurrence}`
                    : providerTokenUsageIdempotencyKey({
                        sessionId: row.session_id,
                        turnId: row.turn_id,
                        scope: "last",
                        occurrenceIdentity: logicalItem.sourceIdentity
                      })
                }
              );
              result.tokenUsageRowsCreated += 1;
            }

            if (
              row.session_id &&
              messageRole &&
              content &&
              projectionPolicy.createMessage
            ) {
              const messageContentForStorage = suppressPlaintextDisplayPayloads
                ? ENCRYPTED_MESSAGE_CONTENT
                : content;
              const messageContentJsonForStorage =
                suppressPlaintextDisplayPayloads
                  ? encryptedDisplayPayloadMarker("messages")
                  : row.raw_json;
              const values = [
                row.session_id,
                row.turn_id,
                ownerUserId,
                row.visibility,
                messageRole,
                messageContentForStorage,
                messageContentJsonForStorage,
                conversationSourceRuntime(row.source_kind, row.metadata),
                captureMethodForConversationItem({
                  sourceTransport: row.source_transport
                }),
                projectionTranscriptItemId,
                `message:${logicalItem.sourceIdentity}`,
                `message:${logicalItem.sourceHash}`,
                estimateProjectionTokens(content),
                row.event_time,
                row.observed_at,
                projectionPolicy.createMemoryEvent,
                projectionPolicy.policyKey,
                projectionPolicySnapshot.revision,
                projectionPolicy.presentation.policyKey,
                projectionPolicy.presentation.policyRevision,
                projectionPolicy.presentation.mode,
                projectionPolicy.presentation.renderer
              ];
              const persist = async () => {
                const inserted = await runDisplayRowUpsert<{
                  id: string;
                  inserted: boolean;
                }>(
                  "koed_projection_message",
                  `
	              with existing as (
	                update messages
                set
                  turn_id = coalesce($2::uuid, messages.turn_id),
                  role = $5,
                  content = $6,
                  content_json = $7,
                  source_runtime = $8,
                  capture_method = $9,
                  transcript_item_id = coalesce(
                    $10,
                    messages.transcript_item_id
                  ),
                  idempotency_key = coalesce($11, messages.idempotency_key),
                  source_hash = coalesce($12, messages.source_hash),
                  token_count = $13,
                  source_event_time = $14,
                  captured_at = least(messages.captured_at, $15),
                  recall_eligible = $16,
                  projection_policy_key = $17,
                  projection_policy_revision = $18,
                  presentation_policy_key = $19,
                  presentation_policy_revision = $20,
                  presentation_mode = $21,
                  presentation_renderer = $22,
                  invalidated_at = null,
                  invalidation_reason = null
                where id = (
                  select id
                  from messages
                  where owner_user_id = $3
                    and visibility = $4::visibility_scope
                    and (
                      ($11::text is not null and idempotency_key = $11)
                      or ($12::text is not null and source_hash = $12)
                      or (
                        $10::text is not null
                        and session_id = $1
                        and transcript_item_id = $10
                      )
                    )
                  order by
                    case
                      when $11::text is not null and idempotency_key = $11 then 0
                      when $12::text is not null and source_hash = $12 then 1
                      when $10::text is not null and transcript_item_id = $10 then 2
                      else 3
                    end,
                    created_at asc,
                    id asc
                  limit 1
                )
                returning id, false as inserted
              ),
              inserted as (
                insert into messages (
                  session_id, turn_id, owner_user_id, visibility,
                  role, content, content_json, source_runtime, capture_method,
                  transcript_item_id, idempotency_key,
                  source_hash, token_count, source_event_time, captured_at,
                  recall_eligible, projection_policy_key,
                  projection_policy_revision, presentation_policy_key,
                  presentation_policy_revision, presentation_mode,
                  presentation_renderer
                )
                select
                  $1, $2, $3, $4, $5, $6, $7,
                  $8, $9, $10, $11, $12, $13, $14, $15,
                  $16, $17, $18, $19, $20, $21, $22
                where not exists (select 1 from existing)
                on conflict do nothing
                returning id, true as inserted
              ),
              fallback as (
                select id, false as inserted
                from messages
                where not exists (select 1 from existing)
                  and not exists (select 1 from inserted)
                  and owner_user_id = $3
                  and visibility = $4::visibility_scope
                  and (
                    ($11::text is not null and idempotency_key = $11)
                    or ($12::text is not null and source_hash = $12)
                    or (
                      $10::text is not null
                      and session_id = $1
                      and transcript_item_id = $10
                    )
                  )
                order by
                  case
                    when $11::text is not null and idempotency_key = $11 then 0
                    when $12::text is not null and source_hash = $12 then 1
                    when $10::text is not null and transcript_item_id = $10 then 2
                    else 3
                  end,
                  created_at asc,
                  id asc
                limit 1
              )
              select * from existing
              union all
              select * from inserted
              union all
              select * from fallback
              limit 1
            `,
                  values,
                  async (client, message) => {
                    await upsertEncryptedFieldPayloadWithClient(
                      client,
                      { userId: ownerUserId },
                      options.envelopeEncryptionProvider!,
                      {
                        sourceTable: "messages",
                        sourceId: message.id,
                        sourceColumn: "content",
                        plaintext: content,
                        rowFamily: "message",
                        scope: {
                          tenantId: ownerUserId,
                          projectId: row.session_project_id,
                          objectClass: "message"
                        },
                        aad: {
                          sessionId: row.session_id,
                          transcriptItemId: projectionTranscriptItemId
                        }
                      }
                    );
                    await upsertEncryptedFieldPayloadWithClient(
                      client,
                      { userId: ownerUserId },
                      options.envelopeEncryptionProvider!,
                      {
                        sourceTable: "messages",
                        sourceId: message.id,
                        sourceColumn: "content_json",
                        plaintext: row.raw_json,
                        rowFamily: "message",
                        scope: {
                          tenantId: ownerUserId,
                          projectId: row.session_project_id,
                          objectClass: "message"
                        },
                        aad: {
                          sessionId: row.session_id,
                          transcriptItemId: projectionTranscriptItemId
                        }
                      }
                    );
                  }
                );
                if (inserted.rows.some((message) => message.inserted)) {
                  result.messagesCreated += 1;
                }
              };
              if (pendingMessages) {
                pendingMessages.push({ values, persist });
                if (pendingMessages.length === 64) await flushMessages();
              } else await persist();
            }

            if (row.session_id && projectionPolicy.createToolEvent) {
              const raw = isRecord(row.raw_json) ? row.raw_json : {};
              const metadata = row.metadata ?? {};
              const toolCall = isRecord(metadata.toolCall)
                ? metadata.toolCall
                : {};
              const callId = conversationItemToolCallId(metadata, toolCall);
              const toolEventIdentity = conversationItemToolEventIdentity(
                row,
                logicalItem,
                callId
              );
              const toolInput = conversationItemToolInput(raw, toolCall);
              const toolResponse = conversationItemToolResponse(
                raw,
                toolCall,
                content,
                { allowContentFallback: true }
              );
              const toolInputForStorage =
                suppressPlaintextDisplayPayloads &&
                toolInput !== null &&
                toolInput !== undefined
                  ? encryptedDisplayPayloadMarker("tool_events")
                  : toolInput;
              const toolResponseForStorage =
                suppressPlaintextDisplayPayloads &&
                toolResponse !== null &&
                toolResponse !== undefined
                  ? encryptedDisplayPayloadMarker("tool_events")
                  : toolResponse;
              const explicitName =
                stringField(metadata, "toolName") ??
                stringField(toolCall, "name") ??
                stringField(toolCall, "title");
              const toolWrite: ToolDisplayWrite = {
                session_id: row.session_id,
                turn_id: row.turn_id,
                owner_user_id: ownerUserId,
                visibility: row.visibility,
                tool_name:
                  explicitName ??
                  stringField(conversationItemToolPayload(raw), "name") ??
                  stringField(conversationItemToolPayload(raw), "title") ??
                  stringField(raw, "tool_name") ??
                  stringField(raw, "name") ??
                  stringField(raw, "method") ??
                  "tool",
                tool_input: toolInputForStorage,
                tool_response: toolResponseForStorage,
                status: stringField(metadata, "status") ?? null,
                source_runtime: conversationSourceRuntime(
                  row.source_kind,
                  row.metadata
                ),
                capture_method: captureMethodForConversationItem({
                  sourceTransport: row.source_transport
                }),
                transcript_item_id: projectionTranscriptItemId,
                idempotency_key: `tool:${toolEventIdentity}`,
                source_hash: `tool:${toolEventIdentity}`,
                source_event_time: row.event_time,
                captured_at: row.observed_at,
                presentation_policy_key:
                  projectionPolicy.presentation.policyKey,
                presentation_policy_revision:
                  projectionPolicy.presentation.policyRevision,
                presentation_mode: projectionPolicy.presentation.mode,
                presentation_renderer: projectionPolicy.presentation.renderer
              };
              if (explicitName == null && callId) {
                const request = {
                  write: toolWrite,
                  owner: row.owner_user_id,
                  callId
                };
                if (pendingTools) pendingToolNames.push(request);
                else await resolveLinkedToolNames(pool, [request]);
              }
              const persist = async () => {
                const inserted = await runDisplayRowUpsert<{
                  id: string;
                  inserted: boolean;
                }>(
                  "koed_projection_tool",
                  `
	              with existing as (
	                update tool_events
                set
                  turn_id = coalesce($2::uuid, tool_events.turn_id),
                  tool_name = case
                    when $5 <> 'tool' or tool_events.tool_name = 'tool'
                      then $5
                    else tool_events.tool_name
                  end,
                  tool_input = coalesce($6::jsonb, tool_events.tool_input),
                  tool_response = coalesce($7::jsonb, tool_events.tool_response),
                  status = coalesce($8, tool_events.status),
                  source_runtime = $9,
                  capture_method = $10,
                  transcript_item_id = case
                    when tool_events.transcript_item_id is null then $11
                    when $11::text is null then tool_events.transcript_item_id
                    when tool_events.transcript_item_id ~ '^[0-9]+$'
                      and $11::text ~ '^[0-9]+$'
                      then least(
                        tool_events.transcript_item_id::bigint,
                        $11::bigint
                      )::text
                    else tool_events.transcript_item_id
                  end,
                  idempotency_key = coalesce($12, tool_events.idempotency_key),
                  source_hash = coalesce($13, tool_events.source_hash),
                  presentation_policy_key = $16,
                  presentation_policy_revision = $17,
                  presentation_mode = $18,
                  presentation_renderer = $19,
                  source_event_time = least(tool_events.source_event_time, $14),
                  captured_at = least(tool_events.captured_at, $15),
                  started_at = case
                    when $6::jsonb is not null
                      then coalesce(tool_events.started_at, $14)
                    else tool_events.started_at
                  end,
                  completed_at = case
                    when $7::jsonb is not null
                      then coalesce(tool_events.completed_at, $14)
                    else tool_events.completed_at
                  end,
                  invalidated_at = null,
                  invalidation_reason = null
                where id = (
                  select id
                  from tool_events
                  where owner_user_id = $3
                    and visibility = $4::visibility_scope
                    and (
                      ($12::text is not null and idempotency_key = $12)
                      or ($13::text is not null and source_hash = $13)
                      or (
                        $11::text is not null
                        and session_id = $1
                        and transcript_item_id = $11
                      )
                    )
                  order by
                    case
                      when $12::text is not null and idempotency_key = $12 then 0
                      when $13::text is not null and source_hash = $13 then 1
                      else 2
                    end,
                    created_at asc,
                    id asc
                  limit 1
                )
                returning id, false as inserted
              ),
              inserted as (
                insert into tool_events (
                  session_id, turn_id, owner_user_id, visibility,
                  tool_name, tool_input, tool_response, status, source_runtime,
                  capture_method, transcript_item_id,
                  idempotency_key, source_hash, source_event_time, captured_at,
                  started_at, completed_at, presentation_policy_key,
                  presentation_policy_revision, presentation_mode,
                  presentation_renderer
                )
                select
                  $1, $2, $3, $4, $5, $6, $7,
                  $8, $9, $10, $11, $12, $13, $14, $15,
                  case when $6::jsonb is not null then $14 else null end,
                  case when $7::jsonb is not null then $14 else null end,
                  $16, $17, $18, $19
                where not exists (select 1 from existing)
                on conflict do nothing
                returning id, true as inserted
              ),
              fallback as (
                select id, false as inserted
                from tool_events
                where not exists (select 1 from existing)
                  and not exists (select 1 from inserted)
                  and owner_user_id = $3
                  and visibility = $4::visibility_scope
                  and (
                    ($12::text is not null and idempotency_key = $12)
                    or ($13::text is not null and source_hash = $13)
                    or (
                      $11::text is not null
                      and session_id = $1
                      and transcript_item_id = $11
                    )
                  )
                order by
                  case
                    when $12::text is not null and idempotency_key = $12 then 0
                    when $13::text is not null and source_hash = $13 then 1
                    else 2
                  end,
                  created_at asc,
                  id asc
                limit 1
              )
              select * from existing
              union all
              select * from inserted
              union all
              select * from fallback
              limit 1
            `,
                  [
                    toolWrite.session_id,
                    toolWrite.turn_id,
                    toolWrite.owner_user_id,
                    toolWrite.visibility,
                    toolWrite.tool_name,
                    jsonbParam(toolWrite.tool_input),
                    jsonbParam(toolWrite.tool_response),
                    toolWrite.status,
                    toolWrite.source_runtime,
                    toolWrite.capture_method,
                    toolWrite.transcript_item_id,
                    toolWrite.idempotency_key,
                    toolWrite.source_hash,
                    toolWrite.source_event_time,
                    toolWrite.captured_at,
                    toolWrite.presentation_policy_key,
                    toolWrite.presentation_policy_revision,
                    toolWrite.presentation_mode,
                    toolWrite.presentation_renderer
                  ],
                  async (client, toolEvent) => {
                    if (toolInput !== null && toolInput !== undefined) {
                      await upsertEncryptedFieldPayloadWithClient(
                        client,
                        { userId: ownerUserId },
                        options.envelopeEncryptionProvider!,
                        {
                          sourceTable: "tool_events",
                          sourceId: toolEvent.id,
                          sourceColumn: "tool_input",
                          plaintext: toolInput,
                          rowFamily: "tool_event",
                          scope: {
                            tenantId: ownerUserId,
                            projectId: row.session_project_id,
                            objectClass: "tool_event"
                          },
                          aad: {
                            sessionId: row.session_id,
                            transcriptItemId: projectionTranscriptItemId
                          }
                        }
                      );
                    }
                    if (toolResponse !== null && toolResponse !== undefined) {
                      await upsertEncryptedFieldPayloadWithClient(
                        client,
                        { userId: ownerUserId },
                        options.envelopeEncryptionProvider!,
                        {
                          sourceTable: "tool_events",
                          sourceId: toolEvent.id,
                          sourceColumn: "tool_response",
                          plaintext: toolResponse,
                          rowFamily: "tool_event",
                          scope: {
                            tenantId: ownerUserId,
                            projectId: row.session_project_id,
                            objectClass: "tool_event"
                          },
                          aad: {
                            sessionId: row.session_id,
                            transcriptItemId: projectionTranscriptItemId
                          }
                        }
                      );
                    }
                  }
                );
                if (inserted.rows.some((toolEvent) => toolEvent.inserted)) {
                  result.toolEventsCreated += 1;
                }
              };
              if (pendingTools) pendingTools.push({ row: toolWrite, persist });
              else await persist();
            }

            if (presentationOnly) {
              continue;
            }

            if (turnCompleteSealReason) {
              if (semanticItem && semanticUnitType === "agent_turn") {
                await queueAgentSemanticItem(semanticItem);
              }
              await flushAgentBundlesForScope(
                boundary.scopeKey,
                turnCompleteSealReason
              );
              await markProjected(sourceIds);
              continue;
            }

            switch (disposition) {
              case "ready_for_semantic_projection": {
                if (!semanticItem || semanticUnitType !== "user_turn") {
                  await markProjected(sourceIds);
                  break;
                }
                await flushAgentBundlesForScope(
                  boundary.scopeKey,
                  "next_user_turn"
                );
                await createSemanticMemoryUnit(
                  "user_turn",
                  [semanticItem],
                  "user_turn"
                );
                await markProjected(sourceIds);
                break;
              }
              case "waiting_for_agent_seal": {
                if (!semanticItem || semanticUnitType !== "agent_turn") {
                  await markProjected(sourceIds);
                  break;
                }
                const queueResult = await queueAgentSemanticItem(semanticItem);
                if (queueResult === "waiting_for_agent_seal") {
                  for (const sourceId of sourceIds) {
                    waitingForAgentSealSourceIds.add(sourceId);
                  }
                }
                break;
              }
              case "raw_only":
              default:
                await markProjected(sourceIds);
            }
          } catch (error) {
            if (
              isRecord(error) &&
              stringField(error, "code") === "projection_policy_changed"
            ) {
              throw error;
            }
            if (presentationOnly) throw error;
            await markProjectionError(sourceIds, error);
          }
        }
        await flushMessages();
        if (pendingTools?.length) {
          try {
            await resolveLinkedToolNames(pool, pendingToolNames);
            const count = await insertHistoricalToolPairs(
              pool,
              pendingTools.map((tool) => tool.row)
            );
            if (count !== null) {
              result.toolEventsCreated += count;
            } else {
              for (const tool of pendingTools) await tool.persist();
            }
          } catch (error) {
            throw new RetryProjectionItems("Retry historical tool writes", {
              cause: error
            });
          }
        }
        if (!presentationOnly) await flushStaleAgentBundles();
        if (batchStatuses && projectedStatusSourceIds.size > 0) {
          const sourceIds = [...projectedStatusSourceIds];
          try {
            await writeProjected(sourceIds);
            result.rawItemsProjected = sourceIds.length;
          } catch (error) {
            // Preserve the same interruption and isolation rules as immediate writes.
            await markProjectionError(sourceIds, error);
          }
        }
        const waitingSourceIds = [...waitingForAgentSealSourceIds].filter(
          (sourceId) => !projectedStatusSourceIds.has(sourceId)
        );
        result.rawItemsWaitingForAgentSeal = waitingSourceIds.length;
        await flushEvents();
        if (!presentationOnly) {
          const staleMs = projectionAgentTurnStaleMs();
          for (const bundle of pendingAgentBundles.values()) {
            const lastActivity = pendingAgentLatestActivityTime(bundle);
            if (lastActivity)
              result.nextAgentSealAtMs = Math.min(
                result.nextAgentSealAtMs ?? Infinity,
                lastActivity.getTime() + staleMs
              );
          }
          // Count only rows whose waiting mark was set by this pass.
          const marks = await pool.query<{ newly_waiting: number }>(
            `
            with updated as (
              update conversation_items
              set agent_seal_waiting_at = case
                when id = any($1::uuid[]) then now()
                else null
              end
              where id = any($2::uuid[])
                and projection_status = 'pending'
                and (agent_seal_waiting_at is null) = (id = any($1::uuid[]))
              returning agent_seal_waiting_at
            )
            select count(*) filter (where agent_seal_waiting_at is not null)::int
              as newly_waiting
            from updated
          `,
            [
              waitingSourceIds,
              uniqueOrderedStrings([
                // Do not clear seal marks or wait on rows in deferred units.
                ...(skipLocked
                  ? visitedSourceIds
                  : rows.rows.map((row) => row.id)),
                ...waitingSourceIds
              ])
            ]
          );
          if (workClass === "historical_import_backfill") {
            result.rawItemsNewlyWaitingForAgentSeal =
              marks.rows[0]?.newly_waiting ?? 0;
          }
        }
        if (pendingUsage.length) {
          try {
            await insertProjectedUsage(pool, actor, pendingUsage);
          } catch (error) {
            throw new RetryProjectionItems("Retry historical usage", {
              cause: error
            });
          }
        }
        const finalPolicyState = await projectionCoordinatorClient.query<{
          revision: string;
        }>(
          "select revision::text as revision from projection_policy_state where id = 1"
        );
        if (
          !presentationOnly &&
          Number(finalPolicyState.rows[0]?.revision ?? 0) !==
            projectionPolicySnapshot.revision
        ) {
          throw Object.assign(
            new Error(
              "Projection Policy changed during conversation projection"
            ),
            { statusCode: 409, code: "projection_policy_changed" }
          );
        }
        const finalPresentationPolicyState =
          await projectionCoordinatorClient.query<{ revision: string }>(
            "select revision::text as revision from conversation_presentation_policy_state where id = 1"
          );
        if (
          Number(finalPresentationPolicyState.rows[0]?.revision ?? 0) !==
          presentationPolicySnapshot.revision
        ) {
          throw Object.assign(
            new Error(
              "Conversation Presentation Policy changed during source processing"
            ),
            {
              statusCode: 409,
              code: "conversation_presentation_policy_changed"
            }
          );
        }
        if (historicalBatch && result.memoryEventScopes.length) {
          try {
            await writeProjectionOutbox(
              pool,
              actor.userId,
              result.memoryEventScopes
            );
          } catch (error) {
            throw new RetryProjectionItems("Retry event dispatch", {
              cause: error
            });
          }
        }
        if (
          input.includeProgressedSessionIds &&
          !presentationOnly &&
          result.rawItemsProjected > 0
        ) {
          result.progressedSessionIds = uniqueOrderedStrings(
            rows.rows.flatMap((row) =>
              row.session_id && projectedStatusSourceIds.has(row.id)
                ? [row.session_id]
                : []
            )
          );
        }
        return result;
      } finally {
        if (presentationPolicyLockAcquired) {
          await projectionCoordinatorClient.query(
            "select pg_advisory_unlock_shared(hashtextextended($1, 0))",
            [presentationPolicyLockKey]
          );
        }
        if (projectionPolicyLockAcquired) {
          await projectionCoordinatorClient.query(
            "select pg_advisory_unlock_shared(hashtextextended($1, 0))",
            [projectionPolicyLockKey]
          );
        }
        for (const lockKey of [...acquiredProjectionResourceLocks].reverse()) {
          await projectionCoordinatorClient.query(
            "select pg_advisory_unlock(hashtextextended($1, 0))",
            [lockKey]
          );
        }
        projectionCoordinatorClient.release();
      }
    },

    async listPendingLcmDispatchScopes(input = {}) {
      const limit = Math.min(Math.max(input.limit ?? 100, 1), 1000);
      const pending = await pool.query<{
        owner_user_id: string;
        visibility: "personal";
        work_class: KoedWorkClass;
        pending_memory_event_ids: string[];
        pending_memory_event_generations: string[];
      }>(
        `
          -- Exclude covered events before inspecting payloads and evidence.
          -- Keep both stages in the same snapshot: invalidating a leaf must
          -- immediately make its events eligible for a new dispatch.
          with uncovered as (
            select me.id, me.owner_user_id, me.session_id, me.visibility,
              me.captured_at, me.payload
            from memory_events me
            where me.visibility = 'personal'
              and me.owner_user_id is not null
              and ($2::uuid is null or me.owner_user_id = $2)
              and me.invalidated_at is null
              and me.personal_deleted_at is null
              and me.include_in_lcm
              and not exists (
                select 1
                from memory_node_sources mns
                join memory_nodes mn on mn.id = mns.memory_node_id
                where mns.memory_event_id = me.id
                  and mn.kind = 'leaf'
                  and mn.invalidated_at is null
                  and mn.personal_deleted_at is null
              )
            -- Keep eligibility checks outside the coverage scan without
            -- forcing PostgreSQL to spool every uncovered payload to disk.
            offset 0
          ), pending_events as (
            select
              me.owner_user_id,
              me.visibility,
              me.id,
              coalesce(
                processing.work_class,
                'normal_embedding_lcm'
              )::text as work_class,
              coalesce((
                select max(mn.invalidated_at)::text
                from memory_node_sources mns
                join memory_nodes mn on mn.id = mns.memory_node_id
                where mns.memory_event_id = me.id
                  and mn.kind = 'leaf'
                  and mn.invalidated_at is not null
              ), 'new') as dispatch_generation,
              row_number() over (
                partition by me.owner_user_id, me.visibility,
                  coalesce(processing.work_class, 'normal_embedding_lcm')
                order by me.captured_at asc, me.id asc
              ) as pending_rank
            from uncovered me
            -- Keep the per-event expression separate so PostgreSQL does not
            -- extract the same metadata again for each approval check.
            cross join lateral (
              select coalesce(me.payload -> 'metadata','{}'::jsonb) as metadata
              offset 0
            ) activity
            left join conversation_projection_processing_outbox processing
              on processing.event_id = me.id
            where ($3::text is null or coalesce(
                processing.work_class,
                'normal_embedding_lcm'
              ) = $3)
              and pds_session_recall_ready(me.session_id)
              and ${semanticMemoryEventEligibleSql("me", "dispatch")}
              and (
                not exists (
                  select 1
                  from pds_logical_replicas pds_replica
                  where pds_replica.local_session_id = me.session_id
                )
                or exists (
                  select 1
                  from conversation_source_artifacts source_authority
                  where source_authority.session_id = me.session_id
                    and source_authority.owner_user_id = me.owner_user_id
                    and source_authority.replica_role = 'origin_local'
                    and source_authority.lifecycle = 'active'
                )
              )
          )
          select
            owner_user_id,
            visibility,
            work_class,
            array_agg(id order by id) as pending_memory_event_ids,
            array_agg(dispatch_generation order by id) as pending_memory_event_generations
          from pending_events
          where pending_rank <= $4
          group by owner_user_id, visibility, work_class
          order by
            case work_class
              when 'live_capture_projection' then 0
              when 'normal_embedding_lcm' then 1
              else 2
            end,
            min(pending_rank) asc, owner_user_id asc
          limit $1
        `,
        [
          limit,
          input.ownerUserId ?? null,
          input.workClass ?? null,
          lcmCompactionMaxEvents()
        ]
      );
      return pending.rows.map((row) => {
        const pendingMemoryEventIds = [...row.pending_memory_event_ids].sort();
        const fingerprint = createHash("sha256")
          .update(
            JSON.stringify(
              pendingMemoryEventIds.map((id, index) => ({
                id,
                generation: row.pending_memory_event_generations[index]
              }))
            )
          )
          .digest("hex");
        return {
          ownerUserId: row.owner_user_id,
          visibility: row.visibility,
          workClass: row.work_class,
          pendingMemoryEventIds,
          dispatchKey: `lcm-dispatch:${row.owner_user_id}:${row.visibility}:${row.work_class}:${fingerprint}`,
          jobId: lcmCompactionQueueJobId(
            row.owner_user_id,
            row.visibility,
            `lcm-dispatch:${row.owner_user_id}:${row.visibility}:${row.work_class}:${fingerprint}`
          )
        };
      });
    },

    async listConversationProjectionActors(input = {}) {
      const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
      const workClass = input.workClass ?? null;
      if (workClass === "historical_import_backfill") {
        // Only the first eligible row in each session can affect actor order.
        const result = await pool.query<{ user_id: string }>(
          `select owner_user_id as user_id from (
            select b.owner_user_id, oldest.observed_at
            from historical_projection_backlog b
            join sessions s on s.id = b.session_id
            cross join lateral (
              select ci.observed_at from conversation_items ci
              where ci.owner_user_id = b.owner_user_id and ci.session_id = b.session_id
                and ci.visibility = b.visibility
                and ci.projection_work_class = 'historical_import_backfill'
                and ci.projection_status in ('pending','error')
                and ci.memory_excluded_at is null and ci.personal_deleted_at is null
              order by ci.observed_at limit 1
            ) oldest
            where b.visibility = 'personal' and b.pending_rows > 0
              and s.invalidated_at is null and s.personal_deleted_at is null
            union all
            select owner_user_id, observed_at from conversation_items
            where session_id is null and visibility = 'personal' and owner_user_id is not null
              and projection_work_class = 'historical_import_backfill'
              and projection_status in ('pending','error')
              and memory_excluded_at is null and personal_deleted_at is null
          ) eligible
          group by owner_user_id order by min(observed_at), owner_user_id limit $1`,
          [limit]
        );
        return result.rows.map((row) => ({ userId: row.user_id }));
      }
      const result = await pool.query<{ user_id: string }>(
        `
        select user_id
        from (
          select ci.owner_user_id as user_id, min(ci.observed_at) as oldest_at
          from conversation_items ci
          left join sessions s on s.id = ci.session_id
          where ci.projection_status in ('pending', 'error')
            and ci.memory_excluded_at is null
            and ci.personal_deleted_at is null
            and (
              ci.session_id is null
              or (
                s.id is not null
                and s.invalidated_at is null
                and s.personal_deleted_at is null
              )
            )
            and ci.visibility = 'personal'
            and ci.owner_user_id is not null
            and ($1::text is null or ci.projection_work_class = $1)
          group by ci.owner_user_id
        ) projection_actors
        order by oldest_at asc, user_id asc
        limit $2
      `,
        [workClass, limit]
      );
      return result.rows.map((row) => ({ userId: row.user_id }));
    },

    async getConversationProjectionBacklog() {
      const result = await pool.query<{
        live_projection_rows: string;
        live_sources: string[] | null;
        parked_live_projection_rows: string;
        historical_import_rows: string;
        historical_import_bytes: string;
      }>(
        `
        with historical as (
          select b.pending_rows, b.pending_bytes
          from historical_projection_backlog b
          join sessions s on s.id = b.session_id
          where s.invalidated_at is null and s.personal_deleted_at is null
          union all
          select 1, octet_length(raw_json::text)::bigint
            + octet_length(coalesce(raw_text, ''))
            + octet_length(coalesce(transport_chunk_text, ''))
          from conversation_items
          where session_id is null
            and projection_work_class = 'historical_import_backfill'
            and projection_status in ('pending', 'error')
            and memory_excluded_at is null and personal_deleted_at is null
        ), historical_totals as (
          select coalesce(sum(pending_rows), 0)::text as rows,
                 coalesce(sum(pending_bytes), 0)::text as bytes
          from historical
        ), backlog_items as (
          select
            ci.owner_user_id,
            ci.visibility,
            ci.source_kind,
            -- Same turn boundary as Projection selection.
            coalesce(ci.session_id::text, ci.external_session_id)
              as boundary_session,
            coalesce(ci.turn_id::text, ci.external_turn_id) as boundary_turn,
            ci.projection_work_class,
            ci.projection_status,
            coalesce(ci.event_time, ci.observed_at) as activity_at,
            ci.agent_seal_waiting_at is not null as waits_for_agent_seal
          from conversation_items ci
          left join sessions s on s.id = ci.session_id
          where ci.projection_status in ('pending', 'error')
            and ci.projection_work_class = 'live_capture_projection'
            and ci.memory_excluded_at is null
            and ci.personal_deleted_at is null
            and (
              ci.session_id is null
              or (
                s.id is not null
                and s.invalidated_at is null
                and s.personal_deleted_at is null
              )
            )
        ), open_live_turns as materialized (
          -- Rows Projection left waiting for an agent seal, in a turn with no
          -- completion signal and recent activity, need no capacity yet.
          select
            bi.owner_user_id, bi.visibility,
            bi.boundary_session, bi.boundary_turn
          from backlog_items bi
          where $1::bigint > 0
            and bi.projection_work_class = 'live_capture_projection'
            and bi.projection_status = 'pending'
            and bi.owner_user_id is not null
            and bi.boundary_session is not null
            and bi.boundary_turn is not null
          group by
            bi.owner_user_id, bi.visibility,
            bi.boundary_session, bi.boundary_turn
          having max(bi.activity_at)
              > now() - $1::bigint * interval '1 millisecond'
            and not exists (
              select 1
              from conversation_items signal
              where signal.owner_user_id = bi.owner_user_id
                and signal.visibility = bi.visibility
                and coalesce(signal.session_id::text, signal.external_session_id)
                  = bi.boundary_session
                and coalesce(signal.turn_id::text, signal.external_turn_id)
                  = bi.boundary_turn
                and signal.personal_deleted_at is null
                and ${turnCompleteSignalSql("signal")}
            )
        )
        select
          count(*) filter (
            where bi.projection_work_class = 'live_capture_projection'
              and t.boundary_session is null
          )::text as live_projection_rows,
          array_agg(distinct bi.source_kind) filter (
            where bi.projection_work_class = 'live_capture_projection'
              and t.boundary_session is null
          ) as live_sources,
          count(*) filter (
            where t.boundary_session is not null
          )::text as parked_live_projection_rows,
          (select rows from historical_totals) as historical_import_rows,
          (select bytes from historical_totals) as historical_import_bytes
        from backlog_items bi
        left join open_live_turns t
          on bi.waits_for_agent_seal
          and bi.projection_status = 'pending'
          and t.owner_user_id = bi.owner_user_id
          and t.visibility = bi.visibility
          and t.boundary_session = bi.boundary_session
          and t.boundary_turn = bi.boundary_turn
      `,
        [projectionAgentTurnStaleMs()]
      );
      const row = result.rows[0];
      return {
        liveProjectionRows: Number(row?.live_projection_rows ?? 0),
        // Never expose arbitrary source strings in local diagnostics.
        liveClients: AI_CLIENT_CONNECTION_IDS.filter((id) =>
          row?.live_sources?.includes(id === "claude" ? "claude-code" : id)
        ),
        parkedLiveProjectionRows: Number(row?.parked_live_projection_rows ?? 0),
        historicalImportRows: Number(row?.historical_import_rows ?? 0),
        historicalImportBytes: Number(row?.historical_import_bytes ?? 0)
      } satisfies ConversationProjectionBacklog;
    },

    async tryAcquireHistoricalProjectionLease() {
      const client = await pool.connect();
      try {
        const acquired = await client.query<{ acquired: boolean }>(
          "select pg_try_advisory_lock($1::bigint) as acquired",
          [historicalProjectionAdvisoryLockId]
        );
        if (!acquired.rows[0]?.acquired) {
          client.release();
          return null;
        }
        let released = false;
        return {
          async release() {
            if (released) return;
            released = true;
            try {
              await client.query("select pg_advisory_unlock($1::bigint)", [
                historicalProjectionAdvisoryLockId
              ]);
            } finally {
              client.release();
            }
          }
        };
      } catch (error) {
        client.release(true);
        throw error;
      }
    },

    async listPendingConversationProjectionProcessing(limit = 1000) {
      const boundedLimit = Math.min(Math.max(limit, 1), 5000);
      const result = await pool.query<{
        event_id: string;
        owner_user_id: string;
        visibility: Visibility;
        work_class: KoedWorkClass;
        include_in_embedding: boolean;
        include_in_lcm: boolean;
        source_event_time: Date | null;
      }>(
        `
        select event_id, owner_user_id, visibility, work_class,
          include_in_embedding, include_in_lcm, source_event_time
        from conversation_projection_processing_outbox
        where dispatched_at is null
        order by
          case work_class
            when 'live_capture_projection' then 0
            when 'normal_embedding_lcm' then 1
            else 2
          end,
          case when work_class = 'historical_import_backfill'
            then source_event_time end desc nulls last,
          case when work_class <> 'historical_import_backfill'
            then created_at end asc,
          event_id asc
        limit $1
      `,
        [boundedLimit]
      );
      return result.rows.map((row) => ({
        eventId: row.event_id,
        userId: row.owner_user_id,
        visibility: row.visibility,
        workClass: row.work_class,
        includeInEmbedding: row.include_in_embedding,
        includeInLcm: row.include_in_lcm,
        sourceEventTime: row.source_event_time?.toISOString() ?? null
      }));
    },

    async markConversationProjectionProcessingDispatched(eventIds) {
      if (eventIds.length === 0) {
        return 0;
      }
      const result = await pool.query(
        `
        update conversation_projection_processing_outbox
        set dispatched_at = now()
        where event_id = any($1::uuid[])
          and dispatched_at is null
      `,
        [eventIds]
      );
      return result.rowCount ?? 0;
    },

    async listSemanticMemoryRebuildActors(input = {}) {
      const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
      const result = await pool.query<{ user_id: string }>(
        `
        select owner_user_id as user_id
        from semantic_memory_rebuild_jobs
        where status in ('pending', 'error')
          and scheduled_after <= now()
          and visibility = 'personal'
          and (
            processing_lease_until is null
            or processing_lease_until < now()
          )
        group by owner_user_id
        order by min(scheduled_after) asc, owner_user_id asc
        limit $1
      `,
        [limit]
      );
      return result.rows.map((row) => ({ userId: row.user_id }));
    },

    async getNextSemanticMemoryRebuildDueAt() {
      const result = await pool.query<{ due_at: Date | null }>(
        `
        select min(
          case
            when status in ('pending', 'error') then scheduled_after
            when status = 'processing' then processing_lease_until
            else null
          end
        ) as due_at
        from semantic_memory_rebuild_jobs
        where status in ('pending', 'error', 'processing')
      `
      );
      return result.rows[0]?.due_at ?? null;
    },

    async processDueSemanticMemoryRebuilds(actor, input = {}) {
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
      const leaseSeconds = Math.min(
        Math.max(input.leaseSeconds ?? 300, 30),
        3600
      );
      const result: SemanticMemoryRebuildResult = {
        jobsClaimed: 0,
        jobsCompleted: 0,
        jobsFailed: 0,
        memoryEventsCreated: 0,
        memoryEventIds: [],
        memoryEventScopes: []
      };
      const claimed = await pool.query<{
        id: string;
        memory_event_id: string;
      }>(
        `
        with candidates as (
          select id
          from semantic_memory_rebuild_jobs
          where owner_user_id = $1
            and visibility = 'personal'
            and status in ('pending', 'error')
            and scheduled_after <= now()
            and (
              processing_lease_until is null
              or processing_lease_until < now()
            )
          order by scheduled_after asc, id asc
          limit $2
          for update skip locked
        )
        update semantic_memory_rebuild_jobs job
        set
          status = 'processing',
          processing_started_at = now(),
          processing_lease_until = now() + ($3::int * interval '1 second'),
          attempt_count = attempt_count + 1,
          last_error_message = null,
          updated_at = now()
        from candidates
        where job.id = candidates.id
        returning job.id, job.memory_event_id
      `,
        [actor.userId, limit, leaseSeconds]
      );
      result.jobsClaimed = claimed.rows.length;

      for (const job of claimed.rows) {
        const projectionPolicyClient = await pool.connect();
        try {
          await projectionPolicyClient.query(
            "select pg_advisory_lock_shared(hashtextextended($1, 0))",
            ["conversation-projection-policy"]
          );
          const created = await rebuiltSemanticMemoryEventsFromSources(
            pool,
            options.envelopeEncryptionProvider,
            {
              actorUserId: actor.userId,
              memoryEventId: job.memory_event_id,
              createMemoryEvent: (eventActor, eventInput) =>
                this.createMemoryEvent(eventActor, eventInput)
            }
          );
          const eventIds = created.map((event) => event.eventId);
          await Promise.all(
            created.map((event) =>
              pool.query(
                `
                insert into conversation_projection_processing_outbox (
                  event_id, owner_user_id, visibility, work_class,
                  include_in_embedding, include_in_lcm
                )
                values ($1, $2, $3, 'normal_embedding_lcm', $4, $5)
                on conflict (event_id) do nothing
              `,
                [
                  event.eventId,
                  actor.userId,
                  event.visibility,
                  event.includeInEmbedding,
                  event.includeInLcm
                ]
              )
            )
          );
          await pool.query(
            `
            update semantic_memory_rebuild_jobs
            set
              status = 'completed',
              processing_lease_until = null,
              replacement_memory_event_ids = $2::uuid[],
              last_error_message = null,
              updated_at = now()
            where id = $1
          `,
            [job.id, eventIds]
          );
          result.jobsCompleted += 1;
          result.memoryEventsCreated += eventIds.length;
          result.memoryEventIds.push(...eventIds);
          result.memoryEventScopes.push(
            ...created.map((event) => ({
              eventId: event.eventId,
              visibility: event.visibility,
              includeInEmbedding: event.includeInEmbedding,
              includeInLcm: event.includeInLcm,
              workClass: "normal_embedding_lcm" as const,
              sourceEventTime: null
            }))
          );
        } catch (error) {
          await pool.query(
            `
            update semantic_memory_rebuild_jobs
            set
              status = 'error',
              scheduled_after = now() + interval '1 minute',
              processing_lease_until = null,
              last_error_message = $2,
              updated_at = now()
            where id = $1
          `,
            [job.id, error instanceof Error ? error.message : String(error)]
          );
          result.jobsFailed += 1;
        } finally {
          await projectionPolicyClient.query(
            "select pg_advisory_unlock_shared(hashtextextended($1, 0))",
            ["conversation-projection-policy"]
          );
          projectionPolicyClient.release();
        }
      }

      return result;
    },

    async getLcmGraphOverview(actor, input = {}) {
      const { selection } = projectPersonalInspectionQuery(actor.userId, input);
      const activeRead = { inspection: true, includeUnassigned: true };
      const historyRead = { ...activeRead, includeInvalidated: true };
      const [embeddingStatus, counts, embeddings] = await Promise.all([
        this.getLocalEmbeddingStatus(),
        pool.query<{
          captured_events: string;
          leaf_nodes: string;
          rollup_nodes: string;
          pending_summaries: string;
          oldest_pending_summary_created_at: Date | null;
          invalidated_records: string;
        }>(
          `
          with visible_nodes as (
            select mn.*, ${personalMemoryNodeSelectionSql("mn.id", "$2", "null", "null", activeRead)} as selection_active
            from memory_nodes mn
            where mn.visibility = 'personal'
              and mn.owner_user_id = $1
              and ${personalMemoryNodeSelectionSql("mn.id", "$2", "null", "null", historyRead)}
          ),
          visible_events as (
            select me.*, ${personalSourceSelectionSql("s", "$2", activeRead)} and me.personal_deleted_at is null as selection_active
            from memory_events me
            left join sessions s on s.id=me.session_id
            where me.visibility = 'personal'
              and me.owner_user_id = $1
              and ${personalSourceSelectionSql("s", "$2", historyRead)}
              and coalesce(me.payload #>> '{metadata,semanticUnitType}', '') <> 'personal_note'
          )
          select
            (select count(*) from visible_events where invalidated_at is null and selection_active)::text as captured_events,
            (select count(*) from visible_nodes where kind = 'leaf' and invalidated_at is null and selection_active)::text as leaf_nodes,
            (select count(*) from visible_nodes where kind = 'rollup' and invalidated_at is null and selection_active)::text as rollup_nodes,
            (select count(*) from visible_nodes where kind in ('leaf', 'rollup') and summary_model is null and invalidated_at is null and selection_active)::text as pending_summaries,
            (select min(created_at) from visible_nodes where kind in ('leaf', 'rollup') and summary_model is null and invalidated_at is null and selection_active) as oldest_pending_summary_created_at,
            (
              (select count(*) from visible_events where invalidated_at is not null)
              + (select count(*) from visible_nodes where invalidated_at is not null)
            )::text as invalidated_records
        `,
          [actor.userId, JSON.stringify(selection)]
        ),
        pool.query<{
          total: string;
          memory_nodes: string;
          memory_events: string;
          messages: string;
        }>(
          `
          select
            count(*)::text as total,
            count(*) filter (where memory_node_id is not null)::text as memory_nodes,
            count(*) filter (where memory_event_id is not null)::text as memory_events,
            count(*) filter (where message_id is not null)::text as messages
          from memory_embeddings me
          where me.invalidated_at is null and me.personal_deleted_at is null
            and (
              exists (
                select 1 from memory_nodes mn
                where mn.id = me.memory_node_id
                  and mn.visibility = 'personal' and mn.owner_user_id = $1
                  and ${personalMemoryNodeSelectionSql("mn.id", "$2", "null", "null")}
              )
              or exists (
                select 1 from memory_events ev left join sessions s on s.id=ev.session_id
                where ev.id = me.memory_event_id
                  and coalesce(ev.payload #>> '{metadata,semanticUnitType}', '') <> 'personal_note'
                  and (
                    ev.visibility = 'personal' and ev.owner_user_id = $1
                  )
                  and ev.invalidated_at is null and ev.personal_deleted_at is null
                  and ${personalSourceSelectionSql("s", "$2")}
              )
              or exists (
                select 1 from messages msg left join sessions s on s.id=msg.session_id
                where msg.id = me.message_id
                  and (
                    msg.visibility = 'personal' and msg.owner_user_id = $1
                  )
                  and msg.invalidated_at is null and msg.recall_eligible=true
                  and ${personalSourceSelectionSql("s", "$2")}
              )
            )
        `,
          [actor.userId, JSON.stringify(selection)]
        )
      ]);
      const row = counts.rows[0]!;
      const embeddingRow = embeddings.rows[0]!;
      const pendingCount = Number(row.pending_summaries);
      const oldestPendingCreatedAt =
        row.oldest_pending_summary_created_at?.toISOString() ?? null;
      const staleThresholdMinutes = 15;
      const stale =
        oldestPendingCreatedAt !== null &&
        Date.now() - Date.parse(oldestPendingCreatedAt) >
          staleThresholdMinutes * 60_000;
      return {
        capturedEvents: Number(row.captured_events),
        leafNodes: Number(row.leaf_nodes),
        rollupNodes: Number(row.rollup_nodes),
        pendingSummaries: pendingCount,
        pendingLcmDiagnostics: {
          pendingCount,
          oldestPendingCreatedAt,
          staleThresholdMinutes,
          stale
        },
        invalidatedRecords: Number(row.invalidated_records),
        embeddings: {
          enabled: embeddingStatus.enabled,
          healthy: embeddingStatus.healthy,
          model: embeddingStatus.model,
          dimensions: embeddingStatus.dimensions,
          total: Number(embeddingRow.total),
          memoryNodes: Number(embeddingRow.memory_nodes),
          memoryEvents: Number(embeddingRow.memory_events),
          messages: Number(embeddingRow.messages)
        }
      };
    },

    async listLcmGraphNodes(actor, input = {}) {
      const projected = projectPersonalInspectionQuery(actor.userId, input);
      input = projected.input;
      const readOptions = {
        includeInvalidated: input.includeInvalidated ?? false,
        includeUnassigned: true,
        inspection: true
      };
      const nodeIds = input.nodeIds?.filter(Boolean) ?? [];
      const limit = nodeIds.length
        ? Math.min(nodeIds.length, 500)
        : Math.min(Math.max(input.limit ?? 100, 1), 500);
      const result = await pool.query<Parameters<typeof mapLcmGraphNode>[0]>(
        `
        select
          mn.id, mn.owner_user_id, mn.visibility, mn.kind, mn.depth,
          mn.summary_text, mn.created_at, mn.updated_at, mn.invalidated_at,
          mn.invalidation_reason, mn.source_event_count, mn.source_token_estimate,
          mn.summary_token_estimate, mn.summary_model, mn.summary_prompt_version,
          mn.summary_structured_json, mn.summary_structured_schema_version,
          mn.lcm_algorithm_version, mn.summary_corrected_at,
          mn.summary_corrected_by_user_id,
          coalesce(repository_scope_id(coalesce(s.repository_override_identity, s.repository_automatic_identity)), 'unassigned') as project_id,
          ${effectiveProjectNameSql("s")} as project_name,
          coalesce(${effectiveProjectPathSql("s")},
            case when s.id is null then ev.payload #>> '{metadata,projectPath}' end
          ) as project_path,
          s.id::text as session_id,
          coalesce(ev.payload #>> '{metadata,externalSessionId}', s.external_session_id, s.id::text) as thread_id,
          coalesce(s.metadata ->> 'threadName', ev.payload #>> '{metadata,threadName}', s.external_session_id, s.id::text) as thread_name,
          count(me.id)::text as embedding_count
        from memory_nodes mn
        left join lateral (
          select mns.memory_event_id
          from memory_node_sources mns
          where mns.memory_node_id = mn.id and mns.memory_event_id is not null
          order by mns.source_order asc
          limit 1
        ) first_source on true
        left join memory_events ev on ev.id = first_source.memory_event_id
        left join sessions s on s.id = ev.session_id
        left join memory_embeddings me on me.memory_node_id = mn.id and me.invalidated_at is null and me.personal_deleted_at is null
        where mn.kind in ('leaf', 'rollup')
          and ($2::boolean = true or mn.invalidated_at is null)
          and ($3::visibility_scope is null or mn.visibility = $3::visibility_scope)
          and ${personalMemoryNodeSelectionSql("mn.id", "$4", "null", "null", readOptions)}
          and ($5::text is null or coalesce(ev.payload #>> '{metadata,externalSessionId}', s.external_session_id, s.id::text) = $5)
          and ($6::text is null or mn.summary_text ilike '%' || $6 || '%' or mn.id::text = $6)
          and ($7::uuid[] is null or mn.id = any($7::uuid[]))
          and mn.visibility = 'personal'
          and mn.owner_user_id = $1
          and ($2::boolean = true or mn.personal_deleted_at is null)
        group by mn.id, ev.id, s.id
        order by mn.updated_at desc, mn.created_at desc
        limit $8
      `,
        [
          actor.userId,
          input.includeInvalidated ?? false,
          input.visibility ?? null,
          JSON.stringify(projected.selection),
          input.threadId ?? null,
          input.query?.trim() || null,
          nodeIds.length ? nodeIds : null,
          limit
        ]
      );
      const authorized = await authorizedPersonalDerivedEvidence(
        pool,
        projected.selection,
        result.rows.map((row) => ({
          source_type: "memory_node",
          source_id: row.id
        })),
        null,
        null,
        false,
        false,
        readOptions
      );
      const hydratedRows = await hydrateRepositoryMemoryNodeRows(
        pool,
        result.rows.filter(
          (row) => authorized.get(`memory_node:${row.id}`) === true
        )
      );
      return hydratedRows.map(mapLcmGraphNode);
    },

    async getLcmGraphNode(actor, nodeId, input = {}) {
      const nodes = await this.listLcmGraphNodes(actor, {
        ...input,
        nodeIds: [nodeId],
        limit: 1
      });
      const node = nodes.find((candidate) => candidate.id === nodeId);
      if (!node) {
        return null;
      }
      const [childRows, parentRows, sourceRows] = await Promise.all([
        pool.query<{ child_memory_node_id: string }>(
          `
          select child_memory_node_id
          from memory_node_children
          where parent_memory_node_id = $1
          order by child_order asc
        `,
          [nodeId]
        ),
        pool.query<{ parent_memory_node_id: string }>(
          `
          select parent_memory_node_id
          from memory_node_children
          where child_memory_node_id = $1
          order by created_at asc
        `,
          [nodeId]
        ),
        pool.query<{ source_id: string }>(
          `
          select coalesce(memory_event_id,message_id,tool_event_id)::text as source_id
          from memory_node_sources
          where memory_node_id = $1
          order by source_order asc
        `,
          [nodeId]
        )
      ]);
      const relatedIds = [
        ...childRows.rows.map((row) => row.child_memory_node_id),
        ...parentRows.rows.map((row) => row.parent_memory_node_id)
      ];
      const visibleNodes = relatedIds.length
        ? await this.listLcmGraphNodes(actor, {
            ...input,
            nodeIds: relatedIds,
            limit: 500
          })
        : [];
      const visibleNodeById = new Map(
        visibleNodes.map((item) => [item.id, item])
      );
      const [sources] = await Promise.all([
        Promise.all(
          sourceRows.rows.map((row) =>
            this.getLcmGraphEvent(actor, row.source_id, {
              ...input,
              includeContent: true,
              includeRaw: false
            })
          )
        )
      ]);
      const childNodes = childRows.rows
        .map((row) => visibleNodeById.get(row.child_memory_node_id))
        .filter((candidate): candidate is LcmGraphNode => Boolean(candidate));
      const parentNodes = parentRows.rows
        .map((row) => visibleNodeById.get(row.parent_memory_node_id))
        .filter((candidate): candidate is LcmGraphNode => Boolean(candidate));
      const visibleSources = sources.filter(
        (candidate): candidate is LcmGraphEvent => Boolean(candidate)
      );
      // Stored source snapshots are never authority for current source text.
      const sourceItems: LcmSourceItem[] = [
        ...childNodes.map((child, position): LcmSourceItem => ({
          kind: "lcm_child",
          nodeId: child.id,
          text: child.summaryText,
          position
        })),
        ...visibleSources.map((source, position): LcmSourceItem => ({
          kind:
            source.metadata.sourceTable === "messages"
              ? "message"
              : source.metadata.sourceTable === "tool_events"
                ? "tool_event"
                : "memory_event",
          sourceTable:
            source.metadata.sourceTable === "messages"
              ? "messages"
              : source.metadata.sourceTable === "tool_events"
                ? "tool_events"
                : "memory_events",
          sourceId: source.id,
          visibility: source.visibility,
          text: source.content ?? source.contentPreview,
          createdAt: source.capturedAt,
          position
        }))
      ];
      return {
        ...node,
        sourceItems,
        childNodes,
        parentNodes,
        sources: sources.filter((candidate): candidate is LcmGraphEvent =>
          Boolean(candidate)
        )
      };
    },

    async updateLcmGraphNode(actor, nodeId, input) {
      const existing = await this.getLcmGraphNode(actor, nodeId, {
        includeInvalidated: false
      });
      if (!existing) {
        return null;
      }
      const suppressPlaintextPayload =
        managedCloudPlaintextMemoryPayloadsDisabled();
      if (
        suppressPlaintextPayload &&
        input.summaryText !== undefined &&
        !options.envelopeEncryptionProvider
      ) {
        throw new Error(
          "Envelope encryption provider is required when plaintext Memory Node storage is disabled"
        );
      }
      const summaryTextForStorage =
        suppressPlaintextPayload && input.summaryText !== undefined
          ? ENCRYPTED_MEMORY_NODE_TEXT
          : input.summaryText;
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(
          `
          update memory_nodes
          set
            summary_text = coalesce($3, summary_text),
            body_text = case when $3::text is null then body_text else $3 end,
            summary_corrected_at = case when $3::text is null then summary_corrected_at else now() end,
            summary_corrected_by_user_id = case when $3::text is null then summary_corrected_by_user_id else $1 end,
            visibility = coalesce($4::visibility_scope, visibility),
            owner_user_id = case
              when $4::visibility_scope = 'personal' then $1
              else owner_user_id
            end,
            updated_at = now()
          where id = $2 and invalidated_at is null
        `,
          [
            actor.userId,
            nodeId,
            summaryTextForStorage ?? null,
            input.visibility ?? null
          ]
        );
        if (
          suppressPlaintextPayload &&
          input.summaryText !== undefined &&
          options.envelopeEncryptionProvider
        ) {
          await persistEncryptedMemoryNodeFields(
            client,
            options.envelopeEncryptionProvider,
            {
              ownerUserId: actor.userId,
              visibility: input.visibility ?? existing.visibility,
              nodeId,
              summaryText: input.summaryText,
              bodyText: input.summaryText
            }
          );
        }
        if (input.summaryText !== undefined) {
          await client.query(
            `
            update memory_embeddings
            set invalidated_at = now(), invalidation_reason = 'lcm_summary_corrected'
            where memory_node_id = $1 and invalidated_at is null
          `,
            [nodeId]
          );
        }
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
      return this.getLcmGraphNode(actor, nodeId, { includeInvalidated: false });
    },

    async invalidateLcmGraphNode(actor, nodeId) {
      return this.deleteMemory(actor, nodeId);
    },

    async listLcmGraphEvents(actor, input = {}) {
      const projected = projectPersonalInspectionQuery(actor.userId, input);
      input = projected.input;
      const readOptions = {
        includeInvalidated: input.includeInvalidated ?? false,
        includeUnassigned: true,
        inspection: true
      };

      const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
      // The linked-node aggregate preserves each event. Bound its lineage work
      // to the authorized page and prevent duplication across source branches.
      const result = await pool.query<
        Parameters<typeof mapLcmGraphEvent>[0] & {
          message_source_metadata: Record<string, unknown> | null;
        }
      >(
        `
        with cursor_order as (
          select coalesce(
            $8::bigint,
            (
              select cursor_event.source_sequence
              from (
                select me.id, me.source_sequence
                from memory_events me
                where me.visibility = 'personal'
                  and me.owner_user_id = $1
                union all
                select
                  msg.id,
                  case
                    when msg.transcript_item_id ~ '^[0-9]+$'
                      then msg.transcript_item_id::bigint
                    else null::bigint
                  end as source_sequence
                from messages msg
                where msg.visibility = 'personal'
                  and msg.owner_user_id = $1
                union all
                select
                  te.id,
                  case
                    when te.transcript_item_id ~ '^[0-9]+$'
                      then te.transcript_item_id::bigint
                    else null::bigint
                  end as source_sequence
                from tool_events te
                where te.visibility = 'personal'
                  and te.owner_user_id = $1
                union all
                select
                  overlay(overlay(md5('approval-activity:' || ci.id::text) placing '5' from 13 for 1) placing 'a' from 17 for 1)::uuid as id,
                  ci.source_sequence
                from conversation_items ci
                where ci.visibility = 'personal'
                  and ci.owner_user_id = $1
                  and ci.personal_deleted_at is null
                  and ${approvalConversationItemSql("ci")}
                  and ${ownerVisibleApprovalPresentationSql("ci")}
              ) cursor_event
              where cursor_event.id = $9::uuid
              limit 1
            )
          ) as source_sequence
        ),
        visible_events as (
          select
            me.id,
            me.owner_user_id,
            case
              when coalesce(me.payload #>> '{metadata,threadKind}', s.metadata ->> 'threadKind') = 'subagent'
                and me.payload ->> 'actor' = 'assistant'
                then 'subagent'
              when coalesce(me.payload #>> '{metadata,threadKind}', s.metadata ->> 'threadKind') = 'subagent'
                and me.payload ->> 'actor' = 'user'
                then 'agent'
              when me.payload #>> '{metadata,transcriptType}' = 'agent_message'
                and me.payload ->> 'actor' = 'assistant'
                then 'agent'
              else me.payload ->> 'actor'
            end as actor,
            coalesce(me.payload ->> 'rawEventType', me.payload ->> 'eventType', me.event_type::text) as event_type,
            me.source_runtime,
            me.capture_method,
            s.model,
            coalesce(repository_scope_id(coalesce(s.repository_override_identity, s.repository_automatic_identity)), 'unassigned') as project_id,
            ${effectiveProjectNameSql("s")} as project_name,
            coalesce(${effectiveProjectPathSql("s")},
              case when s.id is null then me.payload #>> '{metadata,projectPath}' end
            ) as project_path,
            s.id::text as session_id,
            coalesce(me.payload #>> '{metadata,externalSessionId}', s.external_session_id, s.id::text, me.id::text) as thread_id,
            coalesce(s.metadata ->> 'threadName', me.payload #>> '{metadata,threadName}', s.external_session_id, s.id::text, 'Untitled conversation') as thread_name,
            me.source_event_time,
            me.source_sequence,
            me.captured_at,
            me.created_at,
            coalesce(me.source_event_time, me.captured_at) as order_at,
            me.visibility,
            me.invalidated_at,
            me.invalidation_reason,
            me.payload ->> 'content' as content,
            jsonb_build_object('sourceTable', 'memory_events') ||
              coalesce(me.payload -> 'metadata', '{}'::jsonb) as metadata
          from memory_events me
          cross join cursor_order co
          left join sessions s on s.id = me.session_id
          where ($2::boolean = true or me.invalidated_at is null)
            and coalesce(me.payload #>> '{metadata,semanticUnitType}', '') <> 'personal_note'
            and (
              $5::uuid is not null
              or me.session_id is null
              or $11::boolean = true
            )
            and ($3::visibility_scope is null or me.visibility = $3::visibility_scope)
            and ${personalSourceSelectionSql("s", "$12", readOptions)}
            and ($4::text is null or coalesce(me.payload #>> '{metadata,externalSessionId}', s.external_session_id, s.id::text, me.id::text) = $4)
            and ($5::uuid is null or me.id = $5)
            and ($6::text is null or me.payload ->> 'content' ilike '%' || $6 || '%' or me.id::text = $6)
            and (
              $7::timestamptz is null
              or coalesce(me.source_event_time, me.captured_at) < $7::timestamptz
              or (
                coalesce(me.source_event_time, me.captured_at) = $7::timestamptz
                and (
                  (
                    co.source_sequence is null
                    and me.source_sequence is null
                    and $9::uuid is not null
                    and me.id < $9::uuid
                  )
                  or (
                    co.source_sequence is not null
                    and me.source_sequence is not null
                    and me.source_sequence < co.source_sequence
                  )
                  or (
                    co.source_sequence is not null
                    and me.source_sequence = co.source_sequence
                    and $9::uuid is not null
                    and me.id < $9::uuid
                  )
                  or (
                    co.source_sequence is not null
                    and me.source_sequence is null
                  )
                )
              )
            )
            and me.visibility = 'personal'
            and me.owner_user_id = $1
            and ($2::boolean = true or me.personal_deleted_at is null)
          union all
          select
            msg.id,
            msg.owner_user_id,
            case
              when coalesce(s.metadata ->> 'threadKind') = 'subagent'
                and msg.role = 'assistant'
                then 'subagent'
              when coalesce(s.metadata ->> 'threadKind') = 'subagent'
                and msg.role = 'user'
                then 'agent'
              when msg.role = 'assistant'
                then 'agent'
              else msg.role
            end as actor,
            'message'::text as event_type,
            msg.source_runtime,
            msg.capture_method,
            s.model,
            coalesce(repository_scope_id(coalesce(s.repository_override_identity, s.repository_automatic_identity)), 'unassigned') as project_id,
            ${effectiveProjectNameSql("s")} as project_name,
            ${effectiveProjectPathSql("s")} as project_path,
            s.id::text as session_id,
            coalesce(s.metadata ->> 'externalSessionId', s.external_session_id, s.id::text) as thread_id,
            coalesce(s.metadata ->> 'threadName', s.external_session_id, s.id::text, 'Untitled conversation') as thread_name,
            msg.source_event_time,
            case
              when msg.transcript_item_id ~ '^[0-9]+$'
                then msg.transcript_item_id::bigint
              else null::bigint
            end as source_sequence,
            msg.captured_at,
            msg.created_at,
            coalesce(msg.source_event_time, msg.captured_at) as order_at,
            msg.visibility,
            msg.invalidated_at,
            msg.invalidation_reason,
            msg.content,
            jsonb_build_object(
              'sourceTable', 'messages',
              'role', msg.role,
              'transcriptItemId', msg.transcript_item_id,
              'displaySource', 'message',
              'presentation', jsonb_strip_nulls(jsonb_build_object(
                'mode', msg.presentation_mode,
                'renderer', msg.presentation_renderer,
                'policyKey', msg.presentation_policy_key,
                'policyRevision', msg.presentation_policy_revision
              ))
            ) as metadata
          from messages msg
          cross join cursor_order co
          join sessions s on s.id = msg.session_id
          where ($2::boolean = true or msg.invalidated_at is null)
            and $11::boolean = false
            and msg.role <> 'tool'
            and ($3::visibility_scope is null or msg.visibility = $3::visibility_scope)
            and ${personalSourceSelectionSql("s", "$12", readOptions)}
            and ($4::text is null or coalesce(s.metadata ->> 'externalSessionId', s.external_session_id, s.id::text) = $4)
            and ($5::uuid is null or msg.id = $5)
            and ($6::text is null or msg.content ilike '%' || $6 || '%' or msg.id::text = $6)
            and (
              $7::timestamptz is null
              or coalesce(msg.source_event_time, msg.captured_at) < $7::timestamptz
              or (
                coalesce(msg.source_event_time, msg.captured_at) = $7::timestamptz
                and (
                  (
                    co.source_sequence is null
                    and (
                      case
                        when msg.transcript_item_id ~ '^[0-9]+$'
                          then msg.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) is null
                    and $9::uuid is not null
                    and msg.id < $9::uuid
                  )
                  or (
                    co.source_sequence is not null
                    and (
                      case
                        when msg.transcript_item_id ~ '^[0-9]+$'
                          then msg.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) is not null
                    and (
                      case
                        when msg.transcript_item_id ~ '^[0-9]+$'
                          then msg.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) < co.source_sequence
                  )
                  or (
                    co.source_sequence is not null
                    and (
                      case
                        when msg.transcript_item_id ~ '^[0-9]+$'
                          then msg.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) = co.source_sequence
                    and $9::uuid is not null
                    and msg.id < $9::uuid
                  )
                  or (
                    co.source_sequence is not null
                    and (
                      case
                        when msg.transcript_item_id ~ '^[0-9]+$'
                          then msg.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) is null
                  )
                )
              )
            )
            and msg.visibility = 'personal'
            and msg.owner_user_id = $1
          union all
          select
            te.id,
            te.owner_user_id,
            'tool'::text as actor,
            case
              when te.tool_response is not null then 'tool_result'
              else 'tool_call'
            end as event_type,
            te.source_runtime,
            te.capture_method,
            s.model,
            coalesce(repository_scope_id(coalesce(s.repository_override_identity, s.repository_automatic_identity)), 'unassigned') as project_id,
            ${effectiveProjectNameSql("s")} as project_name,
            ${effectiveProjectPathSql("s")} as project_path,
            s.id::text as session_id,
            coalesce(s.metadata ->> 'externalSessionId', s.external_session_id, s.id::text) as thread_id,
            coalesce(s.metadata ->> 'threadName', s.external_session_id, s.id::text, 'Untitled conversation') as thread_name,
            te.source_event_time,
            case
              when te.transcript_item_id ~ '^[0-9]+$'
                then te.transcript_item_id::bigint
              else null::bigint
            end as source_sequence,
            te.captured_at,
            te.created_at,
            coalesce(te.source_event_time, te.captured_at) as order_at,
            te.visibility,
            te.invalidated_at,
            te.invalidation_reason,
            concat_ws(
              E'\n\n',
              'Tool call: ' || te.tool_name,
              case
                when te.tool_input is null then null
                else 'Input:' || E'\n' || regexp_replace(te.tool_input::text, '([,:]) ', '\\1', 'g')
              end,
              case
                when te.tool_response is null then null
                when jsonb_typeof(te.tool_response) = 'string' then 'Output:' || E'\n' || (te.tool_response #>> '{}')
                else 'Output:' || E'\n' || regexp_replace(te.tool_response::text, '([,:]) ', '\\1', 'g')
              end
            ) as content,
            jsonb_build_object(
              'sourceTable', 'tool_events',
              'toolName', te.tool_name,
              'toolCallId', te.transcript_item_id,
              'input', te.tool_input,
              'output', te.tool_response,
              'status', te.status,
              'displaySource', 'tool_event',
              'presentation', jsonb_strip_nulls(jsonb_build_object(
                'mode', te.presentation_mode,
                'renderer', te.presentation_renderer,
                'policyKey', te.presentation_policy_key,
                'policyRevision', te.presentation_policy_revision
              )),
              'toolCall', jsonb_strip_nulls(jsonb_build_object(
                'id', te.transcript_item_id,
                'name', te.tool_name,
                'input', te.tool_input,
                'output', te.tool_response,
                'status', te.status
              ))
            ) as metadata
          from tool_events te
          cross join cursor_order co
          join sessions s on s.id = te.session_id
          where ($2::boolean = true or te.invalidated_at is null)
            and $11::boolean = false
            and ($3::visibility_scope is null or te.visibility = $3::visibility_scope)
            and ${personalSourceSelectionSql("s", "$12", readOptions)}
            and ($4::text is null or coalesce(s.metadata ->> 'externalSessionId', s.external_session_id, s.id::text) = $4)
            and ($5::uuid is null or te.id = $5)
            and (
              $6::text is null
              or te.tool_name ilike '%' || $6 || '%'
              or te.tool_input::text ilike '%' || $6 || '%'
              or te.tool_response::text ilike '%' || $6 || '%'
              or te.id::text = $6
            )
            and (
              $7::timestamptz is null
              or coalesce(te.source_event_time, te.captured_at) < $7::timestamptz
              or (
                coalesce(te.source_event_time, te.captured_at) = $7::timestamptz
                and (
                  (
                    co.source_sequence is null
                    and (
                      case
                        when te.transcript_item_id ~ '^[0-9]+$'
                          then te.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) is null
                    and $9::uuid is not null
                    and te.id < $9::uuid
                  )
                  or (
                    co.source_sequence is not null
                    and (
                      case
                        when te.transcript_item_id ~ '^[0-9]+$'
                          then te.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) is not null
                    and (
                      case
                        when te.transcript_item_id ~ '^[0-9]+$'
                          then te.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) < co.source_sequence
                  )
                  or (
                    co.source_sequence is not null
                    and (
                      case
                        when te.transcript_item_id ~ '^[0-9]+$'
                          then te.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) = co.source_sequence
                    and $9::uuid is not null
                    and te.id < $9::uuid
                  )
                  or (
                    co.source_sequence is not null
                    and (
                      case
                        when te.transcript_item_id ~ '^[0-9]+$'
                          then te.transcript_item_id::bigint
                        else null::bigint
                      end
                    ) is null
                  )
                )
              )
            )
            and te.visibility = 'personal'
            and te.owner_user_id = $1
          union all
          select
            overlay(overlay(md5('approval-activity:' || ci.id::text) placing '5' from 13 for 1) placing 'a' from 17 for 1)::uuid as id,
            ci.owner_user_id,
            null::text as actor,
            'approval_activity'::text as event_type,
            case
              when ci.source_kind = 'codex' then 'codex'::source_runtime
              else null::source_runtime
            end as source_runtime,
            case
              when ci.source_transport in ('transcript', 'historical_import')
                then 'transcript'::capture_method
              else 'api'::capture_method
            end as capture_method,
            s.model,
            coalesce(repository_scope_id(coalesce(s.repository_override_identity, s.repository_automatic_identity)), 'unassigned') as project_id,
            ${effectiveProjectNameSql("s")} as project_name,
            ${effectiveProjectPathSql("s")} as project_path,
            s.id::text as session_id,
            coalesce(ci.metadata ->> 'parentThreadId', ci.external_thread_id, ci.external_session_id, s.external_session_id, s.id::text) as thread_id,
            coalesce(s.metadata ->> 'threadName', s.external_session_id, s.id::text, 'Untitled conversation') as thread_name,
            ci.event_time as source_event_time,
            ci.source_sequence,
            ci.observed_at as captured_at,
            ci.created_at,
            coalesce(ci.event_time, ci.observed_at) as order_at,
            ci.visibility,
            null::timestamptz as invalidated_at,
            null::text as invalidation_reason,
            'Approval activity'::text as content,
            jsonb_strip_nulls(jsonb_build_object(
              'sourceTable', 'conversation_items',
              'activitySourceId', ci.id,
              'approvalActivity', coalesce(
                ci.metadata -> 'approvalActivity',
                jsonb_build_object(
                  'kind', case
                    when ci.metadata ? 'approvalReviewTranscriptDisplay'
                      then 'approval_review_envelope'
                    else 'approval_helper_conversation'
                  end,
                  'exclusionReason', case
                    when ci.metadata ? 'approvalReviewTranscriptDisplay'
                      then 'approval_activity:review_envelope'
                    else 'approval_activity:helper_conversation'
                  end,
                  'display', case
                    when ci.metadata ? 'approvalReviewTranscriptDisplay'
                      then jsonb_build_object(
                        'kind', 'approval_review',
                        'label', 'Approval activity',
                        'transcript', ci.metadata -> 'approvalReviewTranscriptDisplay'
                      )
                    else jsonb_build_object(
                      'kind', 'approval_status',
                      'label', 'Approval activity',
                      'status', 'helper_conversation'
                    )
                  end
                )
              )
            )) as metadata
          from conversation_items ci
          cross join cursor_order co
          join sessions s on s.id = ci.session_id
          where ci.visibility = 'personal'
            and $11::boolean = false
            and ci.owner_user_id = $1
            and ci.personal_deleted_at is null
            and ${approvalConversationItemSql("ci")}
            and ${ownerVisibleApprovalPresentationSql("ci")}
            and ($3::visibility_scope is null or ci.visibility = $3::visibility_scope)
            and ${personalSourceSelectionSql("s", "$12", readOptions)}
            and ($4::text is null or coalesce(ci.metadata ->> 'parentThreadId', ci.external_thread_id, ci.external_session_id, s.external_session_id, s.id::text) = $4)
            and ($5::uuid is null or overlay(overlay(md5('approval-activity:' || ci.id::text) placing '5' from 13 for 1) placing 'a' from 17 for 1)::uuid = $5)
            and ($6::text is null or overlay(overlay(md5('approval-activity:' || ci.id::text) placing '5' from 13 for 1) placing 'a' from 17 for 1)::uuid::text = $6)
            and (
              $7::timestamptz is null
              or coalesce(ci.event_time, ci.observed_at) < $7::timestamptz
              or (
                coalesce(ci.event_time, ci.observed_at) = $7::timestamptz
                and (
                  (co.source_sequence is null and ci.source_sequence is null and $9::uuid is not null and overlay(overlay(md5('approval-activity:' || ci.id::text) placing '5' from 13 for 1) placing 'a' from 17 for 1)::uuid < $9::uuid)
                  or (co.source_sequence is not null and ci.source_sequence is not null and ci.source_sequence < co.source_sequence)
                  or (co.source_sequence is not null and ci.source_sequence = co.source_sequence and $9::uuid is not null and overlay(overlay(md5('approval-activity:' || ci.id::text) placing '5' from 13 for 1) placing 'a' from 17 for 1)::uuid < $9::uuid)
                  or (co.source_sequence is not null and ci.source_sequence is null)
                )
              )
            )
        ), selected_events as materialized (
          select * from visible_events
          order by order_at desc, source_sequence desc nulls last, id desc
          limit $10
        ), selected_message_sources as materialized (
          -- Read source metadata once for the authorized message page. A
          -- correlated lookup here otherwise scans the journal for every
          -- message in the Conversation, before the page limit is applied.
          select ci.id, ci.owner_user_id, ci.visibility, ci.created_at,
            ci.metadata, ci.external_turn_id, ci.canonical_stable_item_id,
            ci.canonical_item_key, ci.logical_source_id
          from conversation_items ci
          where ci.owner_user_id = $1 and ci.visibility = 'personal'
            and 'message:' || coalesce(
              ci.metadata ->> 'canonicalConversationItemKey',
              ci.canonical_item_key, ci.logical_source_id
            ) = any((
              select array_agg(msg.idempotency_key)
              from selected_events selected
              join messages msg on msg.id = selected.id
              where selected.metadata ->> 'sourceTable' = 'messages'
            )::text[])
        ), selected_message_metadata as materialized (
          select distinct on (msg.id) msg.id,
            jsonb_strip_nulls(jsonb_build_object(
              'approvalReviewTranscriptDisplay',
              ci.metadata -> 'approvalReviewTranscriptDisplay',
              'approvalReview',
              case
                when ci.metadata ->> 'approvalReview' = 'true'
                  then 'true'::jsonb
                else null
              end,
              'clientUserMessageId', ci.metadata ->> 'clientUserMessageId',
              'providerTurnId', ci.external_turn_id,
              'providerItemId', ci.canonical_stable_item_id
            )) as metadata
          from selected_events selected
          join messages msg on msg.id = selected.id
            and selected.metadata ->> 'sourceTable' = 'messages'
          join selected_message_sources ci on ci.owner_user_id = msg.owner_user_id
            and ci.visibility = msg.visibility
            and msg.idempotency_key = 'message:' || coalesce(
              ci.metadata ->> 'canonicalConversationItemKey',
              ci.canonical_item_key, ci.logical_source_id
            )
          where ci.metadata ? 'approvalReviewTranscriptDisplay'
            or ci.metadata ->> 'approvalReview' = 'true'
            or ci.metadata ? 'clientUserMessageId'
            or ci.external_turn_id is not null
            or ci.canonical_stable_item_id is not null
          order by msg.id, ci.created_at asc, ci.id asc
        )
        select
          ve.*,
          message_source.metadata as message_source_metadata,
          coalesce(linked_node_ids.linked_node_ids, array[]::text[]) as linked_node_ids
        from selected_events ve
        left join selected_message_metadata message_source on message_source.id = ve.id
          and ve.metadata ->> 'sourceTable' = 'messages'
        left join lateral (
          select array_agg(mns.memory_node_id::text order by mns.source_order) as linked_node_ids
          from memory_node_sources mns
          where (mns.memory_event_id = ve.id
            or mns.message_id = ve.id
            or mns.tool_event_id = ve.id)
            and ${personalMemoryNodeSelectionSql("mns.memory_node_id", "$12", "null", "null", readOptions)}
        ) linked_node_ids on true
        order by ve.order_at desc, ve.source_sequence desc nulls last, ve.id desc
        limit $10
	      `,
        [
          actor.userId,
          input.includeInvalidated ?? false,
          input.visibility ?? null,
          input.threadId ?? null,
          input.eventId ?? null,
          input.query?.trim() || null,
          input.cursorTimestamp ?? null,
          input.cursorSourceSequence ?? null,
          input.cursorId ?? null,
          limit,
          input.canonicalCapturedSessionEventsOnly ?? false,
          JSON.stringify(projected.selection)
        ]
      );
      const hydratedRows = await Promise.all(
        result.rows.map(async ({ message_source_metadata, ...sourceRow }) => {
          const row = {
            ...sourceRow,
            metadata: {
              ...sourceRow.metadata,
              ...message_source_metadata
            }
          };
          if (
            row.metadata?.sourceTable === "messages" &&
            row.content === ENCRYPTED_MESSAGE_CONTENT
          ) {
            if (!options.envelopeEncryptionProvider) {
              throw new Error(
                "Envelope encryption provider is required to expand encrypted messages"
              );
            }
            const content = await decryptAuthorizedEncryptedFieldPayload(
              pool,
              options.envelopeEncryptionProvider,
              {
                ownerUserId: row.owner_user_id ?? null,
                sourceTable: "messages",
                sourceId: row.id,
                sourceColumn: "content"
              }
            );
            const contentJson = await decryptAuthorizedEncryptedFieldPayload(
              pool,
              options.envelopeEncryptionProvider,
              {
                ownerUserId: row.owner_user_id ?? null,
                sourceTable: "messages",
                sourceId: row.id,
                sourceColumn: "content_json"
              }
            );
            if (typeof content !== "string" || contentJson === null) {
              throw new Error("Encrypted message source is missing");
            }
            return {
              ...row,
              content,
              metadata: {
                ...row.metadata,
                contentJson
              }
            };
          }
          if (row.metadata?.sourceTable === "tool_events") {
            const metadata = row.metadata ?? {};
            const encryptedInput = isEncryptedDisplayPayloadMarker(
              metadata.input,
              "tool_events"
            );
            const encryptedOutput = isEncryptedDisplayPayloadMarker(
              metadata.output,
              "tool_events"
            );
            if (encryptedInput || encryptedOutput) {
              if (!options.envelopeEncryptionProvider) {
                throw new Error(
                  "Envelope encryption provider is required to expand encrypted tool events"
                );
              }
              const inputPayload = encryptedInput
                ? await decryptAuthorizedEncryptedFieldPayload(
                    pool,
                    options.envelopeEncryptionProvider,
                    {
                      ownerUserId: row.owner_user_id ?? null,
                      sourceTable: "tool_events",
                      sourceId: row.id,
                      sourceColumn: "tool_input"
                    }
                  )
                : metadata.input;
              const outputPayload = encryptedOutput
                ? await decryptAuthorizedEncryptedFieldPayload(
                    pool,
                    options.envelopeEncryptionProvider,
                    {
                      ownerUserId: row.owner_user_id ?? null,
                      sourceTable: "tool_events",
                      sourceId: row.id,
                      sourceColumn: "tool_response"
                    }
                  )
                : metadata.output;
              if (
                (encryptedInput && inputPayload === null) ||
                (encryptedOutput && outputPayload === null)
              ) {
                throw new Error("Encrypted tool event source is missing");
              }
              const toolName =
                typeof metadata.toolName === "string"
                  ? metadata.toolName
                  : "tool";
              return {
                ...row,
                content: formatToolEventContent(
                  toolName,
                  inputPayload,
                  outputPayload
                ),
                metadata: {
                  ...metadata,
                  input: inputPayload,
                  output: outputPayload,
                  toolCall: {
                    ...(isRecord(metadata.toolCall) ? metadata.toolCall : {}),
                    input: inputPayload,
                    output: outputPayload
                  }
                }
              };
            }
          }
          if (
            row.metadata?.sourceTable !== "memory_events" ||
            (row.content && row.content !== ENCRYPTED_MEMORY_EVENT_TEXT) ||
            !hasMemoryEventEncryptionProvider
          ) {
            return row;
          }
          const payload = await decryptAuthorizedMemoryEventPayload(
            pool,
            await resolveMemoryEventEncryptionProvider(row.id),
            {
              ownerUserId: row.owner_user_id ?? null,
              memoryEventId: row.id
            }
          );
          return payload?.content
            ? {
                ...row,
                content: payload.content,
                actor: row.actor ?? payload.actor ?? null,
                metadata: {
                  ...row.metadata,
                  ...payload.metadata,
                  sourceTable: "memory_events"
                }
              }
            : row;
        })
      );
      const sharingMetadata =
        input.canonicalCapturedSessionEventsOnly && input.includeContent
          ? await personalSharingToolMetadata(
              pool,
              options.envelopeEncryptionProvider,
              actor,
              hydratedRows
            )
          : new Map<string, Record<string, unknown>>();
      return hydratedRows.map((row) =>
        mapLcmGraphEvent({
          ...row,
          metadata: sharingMetadata.get(row.id) ?? row.metadata,
          includeContent: input.includeContent ?? false,
          includeRaw: input.includeRaw ?? false
        })
      );
    },

    async listLcmGraphThreads(actor, input = {}) {
      const sessionIds = input.sessionIds
        ? personalOwnerIdSchema.array().min(1).max(100).parse(input.sessionIds)
        : null;
      const projected = projectPersonalInspectionQuery(actor.userId, input);
      input = projected.input;
      const readOptions = {
        includeInvalidated: input.includeInvalidated ?? false,
        includeUnassigned: true,
        inspection: true,
        sessionIdsParameter: "$10"
      };

      const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
      const offset = Math.max(input.offset ?? 0, 0);
      const result = await pool.query<
        Parameters<typeof mapLcmGraphThreadRow>[0]
      >(
        `
        with visible_thread_rows as (
          select
            me.id::text as id,
            'event' as row_kind,
            coalesce(repository_scope_id(coalesce(s.repository_override_identity, s.repository_automatic_identity)), 'unassigned') as project_id,
            ${effectiveProjectNameSql("s")} as project_name,
            coalesce(${effectiveProjectPathSql("s")},
              case when s.id is null then me.payload #>> '{metadata,projectPath}' end
            ) as project_path,
            case
              when s.repository_override_identity is not null then 'user_override'
              when s.repository_automatic_identity is not null then 'detected'
              else null
            end as project_assignment_source,
            coalesce(s.captured_project_provenance, '{}'::jsonb) as captured_project_provenance,
            jsonb_build_object('state', coalesce(s.repository_assignment_state, 'historical_unresolved'), 'version', coalesce(s.repository_assignment_version, 1), 'automatic', s.repository_automatic_identity, 'override', s.repository_override_identity, 'effective', coalesce(s.repository_override_identity, s.repository_automatic_identity)) as repository_assignment,
            coalesce(me.payload #>> '{metadata,externalSessionId}', s.external_session_id, s.id::text, me.id::text) as thread_id,
            coalesce(s.metadata ->> 'threadName', me.payload #>> '{metadata,threadName}', s.external_session_id, s.id::text, 'Untitled conversation') as thread_name,
            me.session_id,
            coalesce(s.source_runtime, me.source_runtime) as source_ai_client,
            case
              when coalesce(
                me.payload #>> '{metadata,threadKind}',
                me.payload #>> '{metadata,thread_kind}',
                me.payload #>> '{metadata,threadSource}',
                me.payload #>> '{metadata,thread_source}',
                s.metadata ->> 'threadKind',
                s.metadata ->> 'thread_kind',
                s.metadata ->> 'threadSource',
                s.metadata ->> 'thread_source'
              ) = 'subagent'
                then 'subagent'
              else 'conversation'
            end as thread_kind,
            coalesce(
              me.payload #>> '{metadata,parentThreadId}',
              me.payload #>> '{metadata,parent_thread_id}',
              me.payload #>> '{metadata,parentExternalSessionId}',
              me.payload #>> '{metadata,parent_external_session_id}',
              s.metadata ->> 'parentThreadId',
              s.metadata ->> 'parent_thread_id',
              s.metadata ->> 'parentExternalSessionId',
              s.metadata ->> 'parent_external_session_id'
            ) as parent_thread_id,
            coalesce(
              me.payload #>> '{metadata,parentSessionId}',
              me.payload #>> '{metadata,parent_session_id}',
              s.metadata ->> 'parentSessionId',
              s.metadata ->> 'parent_session_id'
            ) as parent_session_id,
            coalesce(me.source_event_time, me.captured_at) as event_order_at,
            me.captured_at,
            coalesce(me.source_event_time, me.captured_at) as order_at,
            me.source_sequence,
            me.invalidated_at,
            me.payload ->> 'content' as content
          from memory_events me
          left join sessions s on s.id = me.session_id
          where ($2::boolean = true or me.invalidated_at is null)
            and coalesce(me.payload #>> '{metadata,semanticUnitType}', '') <> 'personal_note'
            and ($3::visibility_scope is null or me.visibility = $3::visibility_scope)
            and ${personalSourceSelectionSql("s", "$8", readOptions)}
            and ($4::text is null or coalesce(me.payload #>> '{metadata,externalSessionId}', s.external_session_id, s.id::text, me.id::text) = $4)
            and (
              $5::text is null
              or me.payload ->> 'content' ilike '%' || $5 || '%'
              or me.id::text = $5
              or coalesce(s.metadata ->> 'threadName', me.payload #>> '{metadata,threadName}', s.external_session_id, s.id::text, 'Untitled conversation') ilike '%' || $5 || '%'
              or ${effectiveProjectNameSql("s")} ilike '%' || $5 || '%'
            )
            and me.visibility = 'personal'
            and me.owner_user_id = $1
            and ($2::boolean = true or me.personal_deleted_at is null)
          union all
          select
            s.id::text as id,
            'session' as row_kind,
            coalesce(repository_scope_id(coalesce(s.repository_override_identity, s.repository_automatic_identity)), 'unassigned') as project_id,
            ${effectiveProjectNameSql("s")} as project_name,
            ${effectiveProjectPathSql("s")} as project_path,
            case
              when s.repository_override_identity is not null then 'user_override'
              when s.repository_automatic_identity is not null then 'detected'
              else null
            end as project_assignment_source,
            s.captured_project_provenance as captured_project_provenance,
            jsonb_build_object('state', coalesce(s.repository_assignment_state, 'historical_unresolved'), 'version', coalesce(s.repository_assignment_version, 1), 'automatic', s.repository_automatic_identity, 'override', s.repository_override_identity, 'effective', coalesce(s.repository_override_identity, s.repository_automatic_identity)) as repository_assignment,
            coalesce(s.metadata ->> 'externalSessionId', s.external_session_id, s.id::text) as thread_id,
            coalesce(s.metadata ->> 'threadName', s.external_session_id, s.id::text, 'Untitled conversation') as thread_name,
            s.id as session_id,
            s.source_runtime as source_ai_client,
            case
              when coalesce(
                s.metadata ->> 'threadKind',
                s.metadata ->> 'thread_kind',
                s.metadata ->> 'threadSource',
                s.metadata ->> 'thread_source'
              ) = 'subagent' then 'subagent'
              else 'conversation'
            end as thread_kind,
            coalesce(
              s.metadata ->> 'parentThreadId',
              s.metadata ->> 'parent_thread_id',
              s.metadata ->> 'parentExternalSessionId',
              s.metadata ->> 'parent_external_session_id'
            ) as parent_thread_id,
            coalesce(
              s.metadata ->> 'parentSessionId',
              s.metadata ->> 'parent_session_id'
            ) as parent_session_id,
            null::timestamptz as event_order_at,
            s.created_at as captured_at,
            s.created_at as order_at,
            null::bigint as source_sequence,
            s.invalidated_at,
            null::text as content
          from sessions s
          where ($2::boolean = true or s.invalidated_at is null)
            and ($3::visibility_scope is null or s.visibility = $3::visibility_scope)
            and btrim(coalesce(s.metadata ->> 'threadName', '')) <> ''
            and s.metadata ->> 'threadName' <> coalesce(s.external_session_id, '')
            and s.metadata ->> 'threadName' <> s.id::text
            and ${personalSourceSelectionSql("s", "$8", readOptions)}
            and ($4::text is null or coalesce(s.metadata ->> 'externalSessionId', s.external_session_id, s.id::text) = $4)
            and (
              $5::text is null
              or s.id::text = $5
              or coalesce(s.metadata ->> 'threadName', s.external_session_id, s.id::text, 'Untitled conversation') ilike '%' || $5 || '%'
              or ${effectiveProjectNameSql("s")} ilike '%' || $5 || '%'
            )
            and s.visibility = 'personal'
            and s.owner_user_id = $1
        ),
        ranked_threads as (
          select
            project_id,
            (array_agg(project_name order by order_at desc, source_sequence desc nulls last, id desc))[1] as project_name,
            (array_agg(project_path order by order_at desc, source_sequence desc nulls last, id desc))[1] as project_path,
            (array_agg(project_assignment_source order by order_at desc, source_sequence desc nulls last, id desc))[1] as project_assignment_source,
            (array_agg(captured_project_provenance order by order_at desc, source_sequence desc nulls last, id desc))[1] as captured_project_provenance,
            (array_agg(repository_assignment order by order_at desc, source_sequence desc nulls last, id desc))[1] as repository_assignment,
            thread_id,
            array_agg(distinct session_id) filter (where session_id is not null) as source_session_ids,
            (array_agg(thread_name order by order_at desc, source_sequence desc nulls last, id desc))[1] as thread_name,
            (array_agg(session_id order by order_at desc, source_sequence desc nulls last, id desc) filter (where session_id is not null))[1] as session_id,
            (array_agg(source_ai_client order by order_at desc, source_sequence desc nulls last, id desc) filter (where session_id is not null and source_ai_client is not null))[1] as source_ai_client,
            (array_agg(thread_kind order by order_at desc, source_sequence desc nulls last, id desc))[1] as thread_kind,
            (array_agg(parent_thread_id order by order_at desc, source_sequence desc nulls last, id desc) filter (where parent_thread_id is not null))[1] as parent_thread_id,
            (array_agg(parent_session_id order by order_at desc, source_sequence desc nulls last, id desc) filter (where parent_session_id is not null))[1] as parent_session_id,
            count(*) filter (where row_kind = 'event')::text as event_count,
            count(*) filter (where row_kind = 'event' and invalidated_at is not null)::text as invalidated_count,
            coalesce(
              max(event_order_at) filter (where row_kind = 'event'),
              max(order_at)
            ) as latest_at,
            coalesce((array_agg(content order by order_at desc, source_sequence desc nulls last, id desc) filter (where content is not null))[1], '') as sample
          from visible_thread_rows
          group by project_id, thread_id, case when $9::boolean then session_id end
          having (not $11::boolean or $12::text is null or
            (project_id collate "C", thread_id collate "C", coalesce((array_agg(session_id order by id))[1]::text,'')) >
            ($12::text collate "C", $13::text collate "C", $14::text))
          order by
          case when $11::boolean then project_id end collate "C",
          case when $11::boolean then thread_id end collate "C",
          case when $11::boolean then coalesce((array_agg(session_id order by id))[1]::text,'') end,
          coalesce(
            max(event_order_at) filter (where row_kind = 'event'),
            max(order_at)
          ) desc, thread_id desc, (array_agg(session_id order by id))[1] desc nulls last
          limit $6 offset $7
        )
        , replica_origins as (
          select distinct on (replica.local_session_id)
            replica.local_session_id, observation.origin_device_id
          from pds_logical_replicas replica
          join ranked_threads page on page.session_id=replica.local_session_id
          join pds_replica_observations observation on observation.replica_id=replica.id
          where replica.owner_user_id=$1 and replica.materialization_state='ready'
            and not exists (
              select 1 from pds_session_closures local_source
              where local_source.source_session_id=replica.local_session_id
                and local_source.owner_user_id=$1
            )
          order by replica.local_session_id, observation.observed_at, observation.id
        )
        select ranked_threads.*, replica_origins.origin_device_id,
          local_memory.logical_memory_id,
          committed_history.historical_evidence_revision,
          coalesce(source_bindings.source_references, '[]'::jsonb) as source_references
        from ranked_threads
        left join lateral (
          select max(cursor.source_line) as historical_evidence_revision
          from conversation_source_artifacts artifact
          join historical_import_sources history on history.artifact_id = artifact.id
            and history.owner_user_id = artifact.owner_user_id
            and history.ai_client = 'claude' and history.raw_ingested_record_count > 0
          join conversation_source_consumer_cursors cursor on cursor.artifact_id = artifact.id
            and cursor.consumer_kind = 'canonical_historical'
          where $11::boolean and ranked_threads.source_ai_client = 'claude-code'
            and artifact.owner_user_id = $1 and artifact.session_id = ranked_threads.session_id
            and artifact.source_kind = 'claude-code' and artifact.source_component_role = 'primary'
            and artifact.source_component_id = 'main' and artifact.prior_generation_closure is null
            and artifact.replica_role = 'origin_local' and artifact.lifecycle in ('active', 'finalizing', 'finalized')
        ) committed_history on true
        left join lateral (
          select jsonb_agg(jsonb_build_object(
            'sessionId', binding.id, 'logicalSessionId', binding.logical_session_id,
            'logicalMemoryId', logical_binding.logical_memory_id
          ) order by binding.id) as source_references
          from sessions binding
          left join local_captured_session_logical_memories logical_binding
            on logical_binding.local_session_id=binding.id and logical_binding.owner_user_id=$1
          where binding.id=any(ranked_threads.source_session_ids::uuid[])
            and ${personalSourceSelectionSql("binding", "$8", readOptions)}
        ) source_bindings on true
        left join replica_origins on replica_origins.local_session_id=ranked_threads.session_id
        left join local_captured_session_logical_memories local_memory
          on local_memory.local_session_id=ranked_threads.session_id
          and local_memory.owner_user_id=$1
        order by
          case when $11::boolean then project_id end collate "C",
          case when $11::boolean then thread_id end collate "C",
          case when $11::boolean then coalesce(session_id::text,'') end,
          latest_at desc, thread_id desc, session_id desc nulls last
      `,
        [
          actor.userId,
          input.includeInvalidated ?? false,
          input.visibility ?? null,
          input.threadId ?? null,
          input.query?.trim() || null,
          limit,
          offset,
          JSON.stringify(projected.selection),
          input.groupBySession ?? false,
          sessionIds,
          input.inventoryOrder ?? false,
          input.inventoryAfter?.projectId ?? null,
          input.inventoryAfter?.threadId ?? null,
          input.inventoryAfter?.sessionId ?? null
        ]
      );

      // Thread navigation must stay cheap. Encrypted content is resolved only
      // when the Conversation itself is opened, never through an N+1 graph scan.
      const threadRows = result.rows.map((row) => ({
        ...row,
        sample: row.sample === ENCRYPTED_MESSAGE_CONTENT ? "" : row.sample
      }));
      const projects = new Map<string, LcmGraphProjectThreads>();
      for (const thread of threadRows.map(mapLcmGraphThreadRow)) {
        const project = projects.get(thread.projectId) ?? {
          id: thread.projectId,
          name: thread.projectName,
          path: thread.projectPath,
          eventCount: 0,
          threads: []
        };
        project.eventCount += thread.eventCount;
        project.threads.push({
          id: thread.id,
          name: thread.name,
          sessionId: thread.sessionId,
          logicalMemoryId: thread.logicalMemoryId,
          sourceReferences: thread.sourceReferences,
          sourceAiClient: thread.sourceAiClient,
          originDeviceId: thread.originDeviceId,
          projectId: thread.projectId,
          projectName: thread.projectName,
          projectPath: thread.projectPath,
          projectAssignmentSource: thread.projectAssignmentSource,
          capturedProjectProvenance: thread.capturedProjectProvenance,
          repositoryAssignment: thread.repositoryAssignment,
          ...(thread.historicalEvidenceRevision !== undefined
            ? { historicalEvidenceRevision: thread.historicalEvidenceRevision }
            : {}),
          eventCount: thread.eventCount,
          invalidatedCount: thread.invalidatedCount,
          latestAt: thread.latestAt,
          sample: thread.sample,
          threadKind: thread.threadKind,
          parentThreadId: thread.parentThreadId,
          parentSessionId: thread.parentSessionId
        });
        projects.set(project.id, project);
      }

      return [...projects.values()];
    },

    async getLcmGraphEvent(actor, eventId, input = {}) {
      const events = await this.listLcmGraphEvents(actor, {
        ...input,
        eventId,
        includeInvalidated: input.includeInvalidated,
        includeContent: input.includeContent,
        includeRaw: input.includeRaw,
        limit: 1
      });
      const event = events.find((candidate) => candidate.id === eventId);
      return event
        ? {
            ...event,
            ...(input.includeRaw
              ? {
                  rawContent:
                    event.rawContent ??
                    (
                      await pool.query<{ content: string | null }>(
                        "select payload ->> 'content' as content from memory_events where id = $1 and owner_user_id=$2 and visibility='personal'",
                        [eventId, actor.userId]
                      )
                    ).rows[0]?.content ??
                    ""
                }
              : {})
          }
        : null;
    },

    async updateLcmGraphEvent(actor, eventId, input) {
      const existing = await this.getLcmGraphEvent(actor, eventId, {
        includeInvalidated: false
      });
      if (!existing) {
        return null;
      }
      const sourceTable =
        typeof existing.metadata.sourceTable === "string"
          ? existing.metadata.sourceTable
          : "memory_events";
      const updateTable =
        sourceTable === "messages" || sourceTable === "tool_events"
          ? sourceTable
          : "memory_events";
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(
          `
          update ${updateTable}
          set
            visibility = coalesce($3::visibility_scope, visibility),
            owner_user_id = case
              when $3::visibility_scope = 'personal' then $1
              else owner_user_id
            end,
            invalidated_at = case when $4::boolean = true then coalesce(invalidated_at, now()) else invalidated_at end,
            invalidation_reason = case when $4::boolean = true then coalesce(invalidation_reason, 'user_deleted') else invalidation_reason end
          where id = $2
        `,
          [
            actor.userId,
            eventId,
            input.visibility ?? null,
            input.invalidated ?? null
          ]
        );
        if (input.invalidated) {
          if (updateTable === "memory_events") {
            await client.query(
              `
              update memory_events
              set updated_at = now()
              where id = $1
            `,
              [eventId]
            );
          }
          await recordAuditEventWithClient(client, {
            actorUserId: actor.userId,
            ownerUserId: actor.userId,
            visibility: input.visibility ?? existing.visibility,
            action: "memory_event.invalidated",
            targetTable: "memory_events",
            targetId: eventId,
            metadata: {
              eventType: existing.eventType,
              projectId: existing.projectId,
              projectName: existing.projectName,
              sessionId: existing.sessionId,
              threadId: existing.threadId,
              threadName: existing.threadName,
              captureMethod: existing.captureMethod,
              sourceRuntime: existing.sourceRuntime
            }
          });
          await suppressCuratedMemoryWithoutActiveEvidenceWithClient(
            client,
            actor,
            options.envelopeEncryptionProvider
          );
        }
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
      if (input.invalidated) {
        if (updateTable === "memory_events") {
          await invalidateDerivedMemoryForMemoryEvents(pool, [eventId]);
        } else {
          await invalidateSemanticMemoryForDisplayEvent(pool, {
            actorUserId: actor.userId,
            eventId,
            sourceTable: updateTable
          });
          if (updateTable === "messages") {
            await pool.query(
              `
              update memory_embeddings
              set invalidated_at = now(), invalidation_reason = 'source_event_deleted'
              where message_id = $1 and invalidated_at is null
            `,
              [eventId]
            );
          }
        }
      }
      return this.getLcmGraphEvent(actor, eventId, {
        includeInvalidated: Boolean(input.invalidated)
      });
    },

    async invalidateLcmGraphEvent(actor, eventId) {
      const updated = await this.updateLcmGraphEvent(actor, eventId, {
        invalidated: true
      });
      return Boolean(updated);
    },

    async exportMemoryRecords(actor) {
      const overview = await this.getLcmGraphOverview(actor);
      const nodes = await this.listLcmGraphNodes(actor, {
        includeInvalidated: true,
        limit: 500
      });
      const events = await this.listLcmGraphEvents(actor, {
        includeInvalidated: true,
        limit: 500
      });
      const curatedMemory =
        await curatedMemoryRepository.exportCuratedMemoryRecords(actor);
      return {
        exportedAt: new Date().toISOString(),
        overview,
        nodes: (
          await Promise.all(
            nodes.map((node) =>
              this.getLcmGraphNode(actor, node.id, { includeInvalidated: true })
            )
          )
        ).filter((node): node is LcmGraphNodeDetail => Boolean(node)),
        events,
        curatedMemory
      };
    },

    async listSourcesNeedingEmbeddings(limit = 100, options) {
      const embeddingModelConfig = resolveSupportedEmbeddingModelConfig(
        process.env.EMBEDDING_MODEL
      );
      const embeddingTable = embeddingTableForDimensions(
        embeddingModelConfig.dimensions
      );
      const portableEmbeddingContractHash =
        deviceEmbeddingContractHash(embeddingModelConfig);
      const result = await pool.query<{
        source_type: EmbeddableSourceType;
        source_id: string;
        owner_user_id: string | null;
        visibility: Visibility;
        source_hash: string | null;
        source_revision: Date | null;
        encrypted_node_text: boolean;
        text: string | null;
        summary_structured_json: unknown;
        summary_model: string | null;
        work_class: KoedWorkClass;
        reconciliation_job_id: string | null;
      }>(
        `
        with sources as (
          select
            'memory_node'::text as source_type,
            mn.id as source_id,
            mn.owner_user_id,
            mn.visibility,
            ${nodeWorkRevisionSql} as source_hash,
            mn.updated_at as source_revision,
            mn.summary_structured_json,
            mn.summary_model,
            mn.work_class,
            null::text as reconciliation_job_id,
            null::timestamptz as source_event_time,
            ${nodeEmbeddingTextSql},
            mn.created_at
          from memory_nodes mn
          where mn.invalidated_at is null and mn.personal_deleted_at is null

          union all

          select
            'memory_event'::text as source_type,
            me.id as source_id,
            me.owner_user_id,
            me.visibility,
            me.source_hash,
            me.updated_at as source_revision,
            null::jsonb as summary_structured_json,
            null::text as summary_model,
            coalesce(
              processing.work_class,
              'normal_embedding_lcm'
            )::text as work_class,
            case when processing.event_id is not null
              then 'projection-embed-' || me.id::text
              else null end as reconciliation_job_id,
            processing.source_event_time,
            false as encrypted_node_text,
            case
              when me.include_in_embedding = false
                then ''
              else coalesce(
                me.payload #>> '{metadata,embeddingContent}',
                me.payload ->> 'content',
                ''
              )
            end as text,
            me.captured_at as created_at
          from memory_events me
          left join conversation_projection_processing_outbox processing
            on processing.event_id = me.id
          where me.invalidated_at is null
            -- Reconciliation uses the same key as the durable local outbox.
            -- Only skip jobs the local queue still owns, before applying LIMIT.
            and not exists (
              select 1 from local_work_queue queued
              where queued.queue_name = $6::text
                and processing.event_id is not null
                and queued.job_key = 'projection-embed-' || me.id::text
                and queued.status in ('pending', 'active')
            )
            and pds_session_recall_ready(me.session_id)
            and me.personal_deleted_at is null
            and ${semanticMemoryEventEligibleSql("me")}

          union all

          select
            'curated_memory'::text as source_type,
            cma.id as source_id,
            cma.owner_user_id,
            cma.visibility,
            encode(digest(
              cma.id::text || ':curated-memory-embedding-v1:' ||
              extract(epoch from greatest(cma.updated_at, coalesce(cmt.updated_at, cma.updated_at)))::text,
              'sha256'
            ), 'hex') as source_hash,
            greatest(cma.updated_at, coalesce(cmt.updated_at, cma.updated_at)) as source_revision,
            null::jsonb as summary_structured_json,
            null::text as summary_model,
            'normal_embedding_lcm'::text as work_class,
            null::text as reconciliation_job_id,
            cma.observed_at as source_event_time,
            false as encrypted_node_text,
            btrim(concat_ws(E'\n',
              cma.assertion_text,
              case when cmt.title is not null then 'Topic: ' || cmt.title end,
              case when cardinality(cma.tags) > 0
                then 'Tags: ' || array_to_string(cma.tags, ', ') end
            )) as text,
            cma.updated_at as created_at
          from curated_memory_assertions cma
          left join curated_memory_topics cmt on cmt.id = cma.topic_id
          where cma.status = 'current'
            and cma.suppressed_at is null
            and (cma.expires_at is null or cma.expires_at > now())
            and ${activeCuratedMemoryEvidencePredicate("cma")}
        )
        select source_type, source_id, owner_user_id, visibility, source_hash,
          source_revision, encrypted_node_text, text, summary_structured_json, summary_model, work_class,
          reconciliation_job_id
        from sources s
        where (
            length(trim(coalesce(s.text, ''))) > 0
            or (
              s.source_type = 'memory_event'
              and coalesce((
                select source_event.include_in_embedding::text
                from memory_events source_event
                where source_event.id = s.source_id
              ), 'true') <> 'false'
              and exists (
                select 1
                from encrypted_field_payloads encrypted
                where encrypted.owner_user_id = s.owner_user_id
                  and encrypted.source_table = 'memory_events'
                  and encrypted.source_id = s.source_id
                  and encrypted.source_column = 'payload'
                  and encrypted.invalidated_at is null
              )
            )
            or (
              s.source_type = 'memory_node'
              and exists (
                select 1
                from encrypted_field_payloads encrypted
                where encrypted.owner_user_id = s.owner_user_id
                  and encrypted.source_table = 'memory_nodes'
                  and encrypted.source_id = s.source_id
                  and encrypted.source_column = 'summary_text'
                  and encrypted.invalidated_at is null
              )
            )
          )
          and not exists (
            select 1
            from memory_embeddings me
            join ${embeddingTable} vectors on vectors.memory_embedding_id = me.id
            where me.invalidated_at is null and me.personal_deleted_at is null
              and ${localEmbeddingMatchSql("me", 1, "work", "vectors")}
              and ${matchingQueuedSourceSql}
              and me.source_hash = coalesce(
                s.source_hash,
                encode(
                  digest(
                    s.source_type || ':' || s.source_id::text || ':' || s.text,
                    'sha256'
                  ),
                  'hex'
                )
              )
              and (
                (s.source_type = 'memory_node' and me.memory_node_id = s.source_id)
                or (s.source_type = 'memory_event' and me.memory_event_id = s.source_id)
                or (s.source_type = 'curated_memory' and me.curated_memory_assertion_id = s.source_id)
              )
            group by me.source_hash, me.embedding_model, me.pds_embedding_receipt->>'artifactId'
            having (me.embedding_model = $1 or count(distinct me.embedding_source_content_hash) = 1)
              and count(*) = max(me.source_chunk_count)
              and count(distinct me.source_chunk_index) = max(me.source_chunk_count)
              and min(me.source_chunk_index) = 0
              and max(me.source_chunk_index) = max(me.source_chunk_count) - 1
              and min(me.source_chunk_count) = max(me.source_chunk_count)
          )
          and (
            ${deviceClaimReadySql(5)}
          )
          and not exists (
            select 1
            from cross_identity_sync_relationships sync_relationship
            where sync_relationship.side = 'target'
              and sync_relationship.state in ('processing', 'partially_available')
              and sync_relationship.revoked_at is null
              and (
                (
                  s.source_type = 'memory_event'
                  and exists (
                    select 1
                    from sync_event_mappings event_mapping
                    where event_mapping.sync_relationship_id = sync_relationship.id
                      and event_mapping.local_memory_event_id = s.source_id
                      and event_mapping.active = true
                  )
                )
                or (
                  s.source_type = 'memory_node'
                  and exists (
                    select 1
                    from sync_summary_node_mappings node_mapping
                    where node_mapping.sync_relationship_id = sync_relationship.id
                      and node_mapping.local_memory_node_id = s.source_id
                      and node_mapping.active = true
                  )
                )
              )
          )
        order by
          case s.work_class
            when 'live_capture_projection' then 0
            when 'normal_embedding_lcm' then 1
            else 2
          end,
          case when s.work_class = 'historical_import_backfill'
            then s.source_event_time end desc nulls last,
          case when s.work_class <> 'historical_import_backfill'
            or s.source_event_time is null then s.created_at end asc,
          s.source_id asc
        limit $4
      `,
        [
          localEmbeddingModel(),
          localEmbeddingDimensions(),
          localEmbeddingVersion(),
          limit,
          portableEmbeddingContractHash,
          options?.localProjectionQueue ?? null
        ]
      );

      const hydratedRows = await Promise.all(
        result.rows.map(async (row) => {
          if (row.source_type === "curated_memory") {
            const assertion =
              await curatedMemoryRepository.getCuratedMemoryAssertion(
                { userId: row.owner_user_id! },
                row.source_id
              );
            return assertion
              ? {
                  ...row,
                  text: [
                    assertion.assertionText,
                    assertion.topicTitle
                      ? `Topic: ${assertion.topicTitle}`
                      : null,
                    assertion.tags.length > 0
                      ? `Tags: ${assertion.tags.join(", ")}`
                      : null
                  ]
                    .filter((value): value is string => Boolean(value))
                    .join("\n")
                }
              : null;
          }
          if (row.source_type === "memory_node") {
            if (!row.encrypted_node_text) {
              if (
                row.summary_model !== null &&
                !isAnchorAwareLcmSummary(row.summary_structured_json)
              ) {
                return null;
              }
              return {
                ...row,
                text: lcmSummaryEmbeddingText(
                  row.text ?? "",
                  row.summary_structured_json,
                  { pending: row.summary_model === null }
                )
              };
            }
            if (!hasMemoryEventEncryptionProvider) {
              throw new Error(
                "Envelope encryption provider is required to embed encrypted Memory Nodes"
              );
            }
            const nodeProvider = await resolveMemoryNodeEncryptionProvider(
              row.source_id
            );
            const summaryText = await decryptAuthorizedEncryptedFieldPayload(
              pool,
              nodeProvider,
              {
                ownerUserId: row.owner_user_id,
                sourceTable: "memory_nodes",
                sourceId: row.source_id,
                sourceColumn: "summary_text"
              }
            );
            const bodyText = await decryptAuthorizedEncryptedFieldPayload(
              pool,
              nodeProvider,
              {
                ownerUserId: row.owner_user_id,
                sourceTable: "memory_nodes",
                sourceId: row.source_id,
                sourceColumn: "body_text"
              }
            );
            const structuredSummary =
              await decryptAuthorizedEncryptedFieldPayload(pool, nodeProvider, {
                ownerUserId: row.owner_user_id,
                sourceTable: "memory_nodes",
                sourceId: row.source_id,
                sourceColumn: "summary_structured_json"
              });
            const text =
              typeof bodyText === "string" &&
              bodyText.trim() &&
              bodyText.trim() !== String(summaryText).trim()
                ? `${summaryText} ${bodyText}`
                : summaryText;
            if (
              row.summary_model !== null &&
              !isAnchorAwareLcmSummary(structuredSummary)
            ) {
              return null;
            }
            return {
              ...row,
              text:
                typeof text === "string"
                  ? lcmSummaryEmbeddingText(text, structuredSummary, {
                      pending: row.summary_model === null
                    })
                  : row.text
            };
          }
          if (
            row.source_type !== "memory_event" ||
            (row.text && row.text !== ENCRYPTED_MEMORY_EVENT_TEXT) ||
            !hasMemoryEventEncryptionProvider
          ) {
            return row;
          }
          const payload = await decryptAuthorizedMemoryEventPayload(
            pool,
            await resolveMemoryEventEncryptionProvider(row.source_id),
            {
              ownerUserId: row.owner_user_id,
              memoryEventId: row.source_id
            }
          );
          return {
            ...row,
            text: memoryEventEmbeddingContent(payload) ?? row.text
          };
        })
      );

      return hydratedRows
        .filter(
          (row): row is NonNullable<typeof row> =>
            row !== null && Boolean(row.text && row.text.trim().length > 0)
        )
        .map((row) => ({
          sourceType: row.source_type,
          sourceId: row.source_id,
          ownerUserId: row.owner_user_id,
          visibility: row.visibility,
          text: row.text!,
          sourceHash:
            row.source_hash ??
            sourceHash(row.source_type, row.source_id, row.text!),
          ...(row.source_revision
            ? { sourceRevision: row.source_revision.toISOString() }
            : {}),
          workClass: row.work_class,
          ...(row.reconciliation_job_id
            ? { reconciliationJobId: row.reconciliation_job_id }
            : {})
        }));
    },

    async getEmbeddableSource(sourceType, sourceId) {
      const result = await pool.query<{
        source_type: EmbeddableSourceType;
        source_id: string;
        owner_user_id: string | null;
        visibility: Visibility;
        source_hash: string | null;
        source_revision: Date | null;
        encrypted_node_text: boolean;
        text: string | null;
        summary_structured_json: unknown;
        summary_model: string | null;
      }>(
        `
        with sources as (
          select
            'memory_node'::text as source_type,
            mn.id as source_id,
            mn.owner_user_id,
            mn.visibility,
            ${nodeWorkRevisionSql} as source_hash,
            mn.updated_at as source_revision,
            mn.summary_structured_json,
            mn.summary_model,
            ${nodeEmbeddingTextSql}
          from memory_nodes mn
          where mn.invalidated_at is null and mn.personal_deleted_at is null

          union all

          select
            'memory_event'::text as source_type,
            me.id as source_id,
            me.owner_user_id,
            me.visibility,
            me.source_hash,
            me.updated_at as source_revision,
            null::jsonb as summary_structured_json,
            null::text as summary_model,
            false as encrypted_node_text,
            case
              when me.include_in_embedding = false
                then ''
              else coalesce(
                me.payload #>> '{metadata,embeddingContent}',
                me.payload ->> 'content',
                ''
              )
            end as text
          from memory_events me
          where me.invalidated_at is null and pds_session_recall_ready(me.session_id) and me.personal_deleted_at is null
            and ${semanticMemoryEventEligibleSql("me")}

          union all

          select
            'curated_memory'::text as source_type,
            cma.id as source_id,
            cma.owner_user_id,
            cma.visibility,
            encode(digest(
              cma.id::text || ':curated-memory-embedding-v1:' ||
              extract(epoch from greatest(cma.updated_at, coalesce(cmt.updated_at, cma.updated_at)))::text,
              'sha256'
            ), 'hex') as source_hash,
            greatest(cma.updated_at, coalesce(cmt.updated_at, cma.updated_at)) as source_revision,
            null::jsonb as summary_structured_json,
            null::text as summary_model,
            false as encrypted_node_text,
            btrim(concat_ws(E'\n',
              cma.assertion_text,
              case when cmt.title is not null then 'Topic: ' || cmt.title end,
              case when cardinality(cma.tags) > 0
                then 'Tags: ' || array_to_string(cma.tags, ', ') end
            )) as text
          from curated_memory_assertions cma
          left join curated_memory_topics cmt on cmt.id = cma.topic_id
          where cma.status = 'current'
            and cma.suppressed_at is null
            and (cma.expires_at is null or cma.expires_at > now())
            and ${activeCuratedMemoryEvidencePredicate("cma")}
        )
        select source_type, source_id, owner_user_id, visibility, source_hash,
          source_revision, encrypted_node_text, text, summary_structured_json, summary_model
        from sources
        where source_type = $1
          and source_id = $2
          and (
            length(trim(coalesce(text, ''))) > 0
            or (
              source_type = 'memory_event'
              and coalesce((
                select source_event.include_in_embedding::text
                from memory_events source_event
                where source_event.id = sources.source_id
              ), 'true') <> 'false'
              and exists (
                select 1
                from encrypted_field_payloads encrypted
                where encrypted.owner_user_id = sources.owner_user_id
                  and encrypted.source_table = 'memory_events'
                  and encrypted.source_id = sources.source_id
                  and encrypted.source_column = 'payload'
                  and encrypted.invalidated_at is null
              )
            )
            or (
              source_type = 'memory_node'
              and exists (
                select 1
                from encrypted_field_payloads encrypted
                where encrypted.owner_user_id = sources.owner_user_id
                  and encrypted.source_table = 'memory_nodes'
                  and encrypted.source_id = sources.source_id
                  and encrypted.source_column = 'summary_text'
                and encrypted.invalidated_at is null
              )
            )
            or source_type = 'curated_memory'
          )
        limit 1
      `,
        [sourceType, sourceId]
      );
      const rawRow = result.rows[0];
      if (rawRow?.source_type === "curated_memory") {
        const assertion =
          await curatedMemoryRepository.getCuratedMemoryAssertion(
            { userId: rawRow.owner_user_id! },
            rawRow.source_id
          );
        if (!assertion) return null;
        const text = [
          assertion.assertionText,
          assertion.topicTitle ? `Topic: ${assertion.topicTitle}` : null,
          assertion.tags.length > 0
            ? `Tags: ${assertion.tags.join(", ")}`
            : null
        ]
          .filter((value): value is string => Boolean(value))
          .join("\n");
        return {
          sourceType: rawRow.source_type,
          sourceId: rawRow.source_id,
          ownerUserId: rawRow.owner_user_id,
          visibility: rawRow.visibility,
          text,
          sourceHash:
            rawRow.source_hash ??
            sourceHash(rawRow.source_type, rawRow.source_id, text),
          ...(rawRow.source_revision
            ? { sourceRevision: rawRow.source_revision.toISOString() }
            : {})
        };
      }
      if (
        rawRow?.source_type === "memory_node" &&
        rawRow.summary_model !== null
      ) {
        const structuredSummary = isEncryptedMemoryNodeJsonMarker(
          rawRow.summary_structured_json
        )
          ? await decryptAuthorizedEncryptedFieldPayload(
              pool,
              await resolveMemoryNodeEncryptionProvider(rawRow.source_id),
              {
                ownerUserId: rawRow.owner_user_id,
                sourceTable: "memory_nodes",
                sourceId: rawRow.source_id,
                sourceColumn: "summary_structured_json"
              }
            )
          : rawRow.summary_structured_json;
        if (!isAnchorAwareLcmSummary(structuredSummary)) {
          return null;
        }
      }
      const row =
        rawRow?.source_type === "memory_node" && rawRow.encrypted_node_text
          ? {
              ...rawRow,
              text: await (async () => {
                const nodeProvider = await resolveMemoryNodeEncryptionProvider(
                  rawRow.source_id
                );
                const summaryText =
                  await decryptAuthorizedEncryptedFieldPayload(
                    pool,
                    nodeProvider,
                    {
                      ownerUserId: rawRow.owner_user_id,
                      sourceTable: "memory_nodes",
                      sourceId: rawRow.source_id,
                      sourceColumn: "summary_text"
                    }
                  );
                const bodyText = await decryptAuthorizedEncryptedFieldPayload(
                  pool,
                  nodeProvider,
                  {
                    ownerUserId: rawRow.owner_user_id,
                    sourceTable: "memory_nodes",
                    sourceId: rawRow.source_id,
                    sourceColumn: "body_text"
                  }
                );
                const structuredSummary =
                  await decryptAuthorizedEncryptedFieldPayload(
                    pool,
                    nodeProvider,
                    {
                      ownerUserId: rawRow.owner_user_id,
                      sourceTable: "memory_nodes",
                      sourceId: rawRow.source_id,
                      sourceColumn: "summary_structured_json"
                    }
                  );
                if (typeof summaryText !== "string") {
                  return rawRow.text;
                }
                const text =
                  typeof bodyText === "string" &&
                  bodyText.trim() &&
                  bodyText.trim() !== summaryText.trim()
                    ? `${summaryText} ${bodyText}`
                    : summaryText;
                return lcmSummaryEmbeddingText(text, structuredSummary, {
                  pending: rawRow.summary_model === null
                });
              })()
            }
          : rawRow?.source_type === "memory_event" &&
              (!rawRow.text || rawRow.text === ENCRYPTED_MEMORY_EVENT_TEXT) &&
              hasMemoryEventEncryptionProvider
            ? {
                ...rawRow,
                text: await (async () => {
                  const payload = await decryptAuthorizedMemoryEventPayload(
                    pool,
                    await resolveMemoryEventEncryptionProvider(
                      rawRow.source_id
                    ),
                    {
                      ownerUserId: rawRow.owner_user_id,
                      memoryEventId: rawRow.source_id
                    }
                  );
                  return memoryEventEmbeddingContent(payload) ?? rawRow.text;
                })()
              }
            : rawRow?.source_type === "memory_node"
              ? {
                  ...rawRow,
                  text: lcmSummaryEmbeddingText(
                    rawRow.text ?? "",
                    rawRow.summary_structured_json,
                    { pending: rawRow.summary_model === null }
                  )
                }
              : rawRow;
      return row && row.text && row.text.trim().length > 0
        ? {
            sourceType: row.source_type,
            sourceId: row.source_id,
            ownerUserId: row.owner_user_id,
            visibility: row.visibility,
            text: row.text,
            sourceHash:
              row.source_hash ??
              sourceHash(row.source_type, row.source_id, row.text),
            ...(row.source_revision
              ? { sourceRevision: row.source_revision.toISOString() }
              : {})
          }
        : null;
    },

    async getEmbeddingWorkFence(source, contract, policyUpdatedAt) {
      const fence = await embeddingWorkFence(pool, source, contract);
      if (fence.policyUpdatedAt !== policyUpdatedAt)
        throw new Error("Embedding policy changed before inference");
      return fence.digest;
    },

    async getCurrentSourceEmbeddingChunkCount(input) {
      const embeddingTable = embeddingTableForDimensions(input.dimensions);
      const result = await pool.query<{ chunk_count: number }>(
        `
        select min(me.source_chunk_count)::integer as chunk_count
        from memory_embeddings me
        inner join ${embeddingTable} vectors
          on vectors.memory_embedding_id = me.id
        where me.invalidated_at is null
          and me.personal_deleted_at is null
          and ${localEmbeddingMatchSql("me", 1, "work", "vectors")}
          and me.source_hash = $4
          and (me.embedding_model = $1 or (
            me.owner_user_id = $7::uuid and me.embedding_source_content_hash = $8
          ))
          and (
            ($5 = 'memory_node' and me.memory_node_id = $6::uuid)
            or ($5 = 'memory_event' and me.memory_event_id = $6::uuid)
            or ($5 = 'message' and me.message_id = $6::uuid)
            or ($5 = 'curated_memory' and me.curated_memory_assertion_id = $6::uuid)
          )
        group by me.embedding_model, me.pds_embedding_receipt->>'artifactId'
        having min(me.source_chunk_count) = max(me.source_chunk_count)
          and count(*) = min(me.source_chunk_count)
          and count(distinct me.source_chunk_index) = min(me.source_chunk_count)
          and min(me.source_chunk_index) = 0
          and max(me.source_chunk_index) = min(me.source_chunk_count) - 1
      `,
        [
          input.model,
          input.dimensions,
          input.version,
          input.source.sourceHash,
          input.source.sourceType,
          input.source.sourceId,
          input.source.ownerUserId,
          createHash("sha256")
            .update(input.source.text, "utf8")
            .digest("base64url")
        ]
      );
      return result.rows[0]?.chunk_count ?? null;
    },

    async resolvePersonalEmbeddingArtifact(actor, input) {
      const dimensions = Number(input.contract.dimensions);
      const embeddingTable = embeddingTableForDimensions(dimensions);
      const rows = await pool.query<{
        id: string;
        source_chunk_index: number;
        source_chunk_count: number;
        input_token_count: number | null;
        source_text: string | null;
        embedding_input_hash: string;
        vector_text: string;
      }>(
        `select distinct on (me.source_chunk_index)
                me.id, me.source_chunk_index, me.source_chunk_count,
                me.input_token_count, me.source_text,
                me.embedding_input_hash,
                v.embedding::text as vector_text
           from memory_embeddings me
           join ${embeddingTable} v on v.memory_embedding_id = me.id
          where me.owner_user_id = $1
            and me.visibility = 'personal'
            and me.invalidated_at is null
            and me.personal_deleted_at is null
            and me.embedding_source_content_hash = $2
            and me.embedding_model = $3
            and me.embedding_dimensions = $4
            and me.embedding_version = $5
            and me.model_artifact_hash = $6
            and me.tokenizer = $7
            and me.input_transform = $8
            and me.pooling = $9
            and me.normalization = $10
            and (
              ($11 = 'memory_node' and me.memory_node_id is not null)
              or ($11 = 'memory_event' and me.memory_event_id is not null)
              or ($11 = 'message' and me.message_id is not null)
              or ($11 = 'curated_memory' and me.curated_memory_assertion_id is not null)
            )
          order by me.source_chunk_index, me.created_at, me.id`,
        [
          actor.userId,
          input.sourceContentHash,
          input.contract.modelKey,
          dimensions,
          input.contract.embeddingVersion,
          input.contract.modelArtifactHash,
          input.contract.tokenizer,
          input.contract.inputTransform,
          input.contract.pooling,
          input.contract.normalization,
          input.sourceType
        ]
      );
      const expectedCount = rows.rows[0]?.source_chunk_count ?? 0;
      if (
        expectedCount < 1 ||
        rows.rows.length !== expectedCount ||
        rows.rows.some(
          (row, index) =>
            row.source_chunk_count !== expectedCount ||
            row.source_chunk_index !== index
        )
      ) {
        return null;
      }
      const chunks = await Promise.all(
        rows.rows.map(async (row) => {
          let sourceText = row.source_text;
          if (sourceText === ENCRYPTED_EMBEDDING_SOURCE_TEXT) {
            if (!options.envelopeEncryptionProvider) {
              throw new Error(
                "Personal embedding artifact cannot be decrypted"
              );
            }
            const plaintext = await decryptAuthorizedEncryptedFieldPayload(
              pool,
              options.envelopeEncryptionProvider,
              {
                ownerUserId: actor.userId,
                sourceTable: "memory_embeddings",
                sourceId: row.id,
                sourceColumn: "source_text"
              }
            );
            sourceText = typeof plaintext === "string" ? plaintext : null;
          }
          const vector = JSON.parse(row.vector_text) as unknown;
          if (
            !sourceText ||
            createHash("sha256")
              .update(sourceText, "utf8")
              .digest("base64url") !== row.embedding_input_hash ||
            !Array.isArray(vector) ||
            vector.length !== dimensions ||
            vector.some(
              (value) => typeof value !== "number" || !Number.isFinite(value)
            )
          ) {
            throw new Error("Personal embedding artifact is invalid");
          }
          return {
            chunkIndex: row.source_chunk_index,
            chunkCount: row.source_chunk_count,
            inputTokenCount: row.input_token_count ?? 0,
            sourceText,
            embeddingInputHash: row.embedding_input_hash,
            vector: vector as number[]
          };
        })
      );
      return { chunks };
    },

    async getRetrievalArenaIndexProof(input) {
      const embeddingTable = embeddingTableForDimensions(input.dimensions);
      const result = await pool.query<{
        database_name: string;
        schema_name: string;
        source_id: string;
        embedding_id: string;
        source_hash: string;
        source_text: string | null;
        owner_user_id: string | null;
        vector_sha256: string;
      }>(
        `select current_database() as database_name,
                current_schema() as schema_name,
                embedding.memory_node_id::text as source_id,
                embedding.id::text as embedding_id,
                embedding.source_hash,
                embedding.source_text,
                embedding.owner_user_id,
                encode(digest(vector.embedding::text, 'sha256'), 'hex') as vector_sha256
           from memory_embeddings embedding
           join ${embeddingTable} vector on vector.memory_embedding_id=embedding.id
           join memory_nodes node on node.id=embedding.memory_node_id
          where embedding.invalidated_at is null
            and embedding.personal_deleted_at is null
            and embedding.embedding_model=$2
            and embedding.embedding_dimensions=$3
            and embedding.embedding_version=$4
            and embedding.source_chunk_index=0
            and embedding.source_chunk_count=1
            and embedding.memory_node_id=any($1::uuid[])
            and embedding.owner_user_id=$5::uuid
            and node.owner_user_id=$5::uuid
            and node.invalidated_at is null
            and node.personal_deleted_at is null
          order by embedding.memory_node_id, embedding.id`,
        [
          input.sourceIds,
          input.model,
          input.dimensions,
          input.version,
          input.ownerUserId
        ]
      );
      if (
        result.rows.length !== input.sourceIds.length ||
        new Set(result.rows.map((row) => row.source_id)).size !==
          input.sourceIds.length
      ) {
        throw new Error(
          "isolated Retrieval Arena runtime index does not contain exactly one active vector for every declared document"
        );
      }
      const documents = await Promise.all(
        result.rows.map(async (row) => {
          let sourceText = row.source_text;
          if (sourceText === ENCRYPTED_EMBEDDING_SOURCE_TEXT) {
            if (!options.envelopeEncryptionProvider) {
              throw new Error(
                "isolated Retrieval Arena proof cannot decrypt runtime embedding input"
              );
            }
            const plaintext = await decryptAuthorizedEncryptedFieldPayload(
              pool,
              options.envelopeEncryptionProvider,
              {
                ownerUserId: row.owner_user_id,
                sourceTable: "memory_embeddings",
                sourceId: row.embedding_id,
                sourceColumn: "source_text"
              }
            );
            sourceText = typeof plaintext === "string" ? plaintext : null;
          }
          if (!sourceText) {
            throw new Error(
              `isolated Retrieval Arena runtime embedding ${row.embedding_id} has no verifiable input`
            );
          }
          return {
            sourceId: row.source_id,
            embeddingId: row.embedding_id,
            sourceHash: row.source_hash,
            embeddingInputSha256: createHash("sha256")
              .update(sourceText, "utf8")
              .digest("hex"),
            vectorSha256: row.vector_sha256
          };
        })
      );
      return {
        databaseName: result.rows[0]!.database_name,
        schemaName: result.rows[0]!.schema_name,
        documents
      };
    },

    async getLcmNodeForSummarization(nodeId) {
      const result = await pool.query<LcmNodeForSummarizationRow>(
        `
        select
          id,
          owner_user_id,
          visibility,
          kind,
          depth,
          summary_text,
          source_items_json,
          source_token_estimate,
          summary_token_estimate,
          summary_model,
          summary_prompt_version,
          summary_structured_json,
          summary_structured_schema_version,
          lcm_algorithm_version
        from memory_nodes
        where id = $1
          and invalidated_at is null
          and kind in ('leaf', 'rollup')
        limit 1
      `,
        [nodeId]
      );
      const row = result.rows[0];
      if (!row) {
        return null;
      }
      return mapLcmNodeForSummarization(
        pool,
        row,
        encryptedMemoryNodeColumns(row).size > 0
          ? await resolveMemoryNodeEncryptionProvider(row.id)
          : options.envelopeEncryptionProvider,
        hydrateLcmContextEvent
      );
    },

    async listLcmNodesNeedingSummaries(actor, input = {}) {
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
      const result = await pool.query<LcmNodeForSummarizationRow>(
        `
        select
          mn.id,
          mn.owner_user_id,
          mn.visibility,
          mn.kind,
          mn.depth,
          mn.summary_text,
          mn.source_items_json,
          mn.source_token_estimate,
          mn.summary_token_estimate,
          mn.summary_model,
          mn.summary_prompt_version,
          mn.summary_structured_json,
          mn.summary_structured_schema_version,
          mn.lcm_algorithm_version
        from memory_nodes mn
        where mn.invalidated_at is null and mn.personal_deleted_at is null
          and mn.kind in ('leaf', 'rollup')
          and (
            mn.summary_model is null
            or mn.summary_structured_schema_version is distinct from $2
            or coalesce(mn.summary_structured_json ->> 'contentEncrypted', 'false') = 'true'
            or not coalesce(mn.summary_structured_json ? 'lexical_anchors', false)
          )
          and (
            not exists (
              select 1
              from pds_logical_replicas pds_replica
              where pds_replica.local_session_id = mn.session_id
            )
            or exists (
              select 1
              from conversation_source_artifacts source_authority
              where source_authority.session_id = mn.session_id
                and source_authority.owner_user_id = mn.owner_user_id
                and source_authority.replica_role = 'origin_local'
                and source_authority.lifecycle = 'active'
            )
          )
          and not exists (
            select 1
            from memory_replicas target_replica
            join local_captured_session_logical_memories target_source
              on target_source.logical_memory_id=target_replica.logical_memory_id
            where target_source.local_session_id = mn.session_id
              and target_replica.replica_role = 'target'
          )
          and (
            mn.kind = 'leaf'
            or not exists (
              select 1
              from memory_node_children mnc
              join memory_nodes child on child.id = mnc.child_memory_node_id
              where mnc.parent_memory_node_id = mn.id
                and child.invalidated_at is null and child.personal_deleted_at is null
                and (
                  child.summary_model is null
                  or child.summary_structured_schema_version is distinct from $2
                  or (
                    coalesce(child.summary_structured_json ->> 'contentEncrypted', 'false') <> 'true'
                    and not coalesce(child.summary_structured_json ? 'lexical_anchors', false)
                  )
                )
            )
          )
          and mn.visibility = 'personal'
          and mn.owner_user_id = $1
        order by mn.depth asc, mn.created_at asc, mn.id asc
      `,
        [actor.userId, LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION]
      );

      const candidates: LcmNodeForSummarization[] = [];
      for (const row of result.rows) {
        try {
          const candidate = await mapLcmNodeForSummarization(
            pool,
            row,
            encryptedMemoryNodeColumns(row).size > 0
              ? await resolveMemoryNodeEncryptionProvider(row.id)
              : options.envelopeEncryptionProvider,
            hydrateLcmContextEvent
          );
          if (
            candidate.summaryModel === null ||
            !isAnchorAwareLcmSummary(candidate.summaryStructuredJson)
          ) {
            candidates.push(candidate);
          }
        } catch (error) {
          // Encrypted child summaries cannot be classified in SQL. Mapping the
          // rollup decrypts and normalizes every child, so an incompatible
          // encrypted child reaches this branch and keeps its parent blocked.
          if (
            error instanceof Error &&
            error.message ===
              "Completed LCM summary does not match the current structured summary schema"
          ) {
            continue;
          }
          throw error;
        }
        if (candidates.length >= limit) {
          break;
        }
      }
      return candidates;
    },

    async claimLcmNodesForSummarization(actor, input) {
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
      const leaseMs = Math.min(Math.max(input.leaseMs, 30_000), 3_600_000);
      const candidates = await this.listLcmNodesNeedingSummaries(actor, {
        limit: Math.min(limit * 4, 50)
      });
      const claims: LcmSummaryWorkClaim[] = [];

      for (const node of candidates) {
        if (claims.length >= limit) break;
        const inputRevisionHash = lcmSummaryInputRevisionHash(node);
        let compatibilityContractHash = input.compatibilityContractHash;
        let workIdentity = lcmSummaryWorkIdentity(
          inputRevisionHash,
          compatibilityContractHash
        );
        let pdsAuthority:
          | {
              claimantDeviceId: string;
              claimGeneration: string;
            }
          | undefined;
        const pdsContract = input.pdsContracts?.[node.kind];
        if (
          pdsContract &&
          pdsContract.nodeKind === node.kind &&
          pdsContract.lcmAlgorithmVersion === node.lcmAlgorithmVersion &&
          pdsContract.sourceSelectionPolicy === node.lcmAlgorithmVersion
        ) {
          const topology = await pool.query<{
            group_db_id: string;
            logical_source_id: string;
            source_order: number;
          }>(
            node.kind === "leaf"
              ? `select mapping.group_id as group_db_id,
                        mapping.logical_event_id as logical_source_id,
                        source.source_order
                   from memory_node_sources source
                   join pds_memory_event_mappings mapping
                     on mapping.memory_event_id=source.memory_event_id
                  where source.memory_node_id=$1
                  order by source.source_order`
              : `select mapping.group_id as group_db_id,
                        mapping.logical_node_id as logical_source_id,
                        child.child_order as source_order
                   from memory_node_children child
                   join pds_lcm_node_mappings mapping
                     on mapping.memory_node_id=child.child_memory_node_id
                  where child.parent_memory_node_id=$1
                  order by child.child_order`,
            [node.id]
          );
          const groupIds = new Set(topology.rows.map((row) => row.group_db_id));
          const contextTopology = await pool.query<{
            group_db_id: string;
            logical_event_id: string;
          }>(
            `select mapping.group_id as group_db_id,mapping.logical_event_id
               from memory_node_context_events context
               join pds_memory_event_mappings mapping
                 on mapping.memory_event_id=context.memory_event_id
              where context.memory_node_id=$1`,
            [node.id]
          );
          if (
            topology.rows.length === node.sourceItems.length &&
            groupIds.size === 1 &&
            (contextTopology.rows.length !== (node.contextItems?.length ?? 0) ||
              contextTopology.rows.some(
                (row) => !groupIds.has(row.group_db_id)
              ))
          ) {
            // Portable covered sources must wait for their context dependency
            // mappings instead of escaping PDS authority through a local claim.
            continue;
          }
          if (
            topology.rows.length === node.sourceItems.length &&
            groupIds.size === 1 &&
            contextTopology.rows.length === (node.contextItems?.length ?? 0) &&
            contextTopology.rows.every((row) => groupIds.has(row.group_db_id))
          ) {
            compatibilityContractHash =
              pdsArtifactCompatibilityHash(pdsContract);
            workIdentity = createHash("sha256")
              .update(
                canonicalizePdsJson({
                  artifactClass: "lcm_node/v1",
                  nodeKind: node.kind,
                  orderedSourceIds: topology.rows.map(
                    (row) => row.logical_source_id
                  ),
                  ...(contextTopology.rows.length
                    ? {
                        contextEventIds: contextTopology.rows.map(
                          (row) => row.logical_event_id
                        )
                      }
                    : {}),
                  compatibilityContractHash,
                  correctedRevision: "0"
                })
              )
              .digest("base64url");
            const groupDbId = topology.rows[0]!.group_db_id;
            await pool.query(
              `update pds_lcm_work_intents
                  set state='superseded',updated_at=now()
                where group_id=$1 and memory_node_id=$2
                  and work_identity<>$3
                  and state in ('pending','claimed')`,
              [groupDbId, node.id, workIdentity]
            );
            await pool.query(
              `insert into pds_lcm_work_intents (
                 group_id,owner_user_id,memory_node_id,work_identity,
                 work_class,compatibility_contract_hash,
                 compatibility_contract_json,input_revision_hash,state
               ) values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'pending')
               on conflict (group_id,work_identity) do update set
                 memory_node_id=excluded.memory_node_id,
                 work_identity=excluded.work_identity,
                 compatibility_contract_json=
                   excluded.compatibility_contract_json,
                 state=case
                   when pds_lcm_work_intents.state in ('claimed','completed')
                   then pds_lcm_work_intents.state
                   else 'pending'
                 end,
                 updated_at=now()`,
              [
                groupDbId,
                actor.userId,
                node.id,
                workIdentity,
                node.kind === "leaf" ? "lcm_leaf" : "lcm_rollup",
                compatibilityContractHash,
                JSON.stringify(pdsContract),
                inputRevisionHash
              ]
            );
            await pool.query(
              "select pg_notify('koed_pds_local_sync','lcm_work_intent')"
            );
            const authorityClaim = await pool.query<{
              claimant_device_id: string;
              claim_generation: string;
            }>(
              `select claimant_device_id,claim_generation
                 from pds_semantic_work_claims
                where group_id=$1 and work_identity=$2
                  and compatibility_contract_hash=$3 and state='active'
                  and expires_at>now()`,
              [groupDbId, workIdentity, compatibilityContractHash]
            );
            const activeAuthorityClaim = authorityClaim.rows[0];
            if (!activeAuthorityClaim) continue;
            pdsAuthority = {
              claimantDeviceId: activeAuthorityClaim.claimant_device_id,
              claimGeneration: activeAuthorityClaim.claim_generation
            };
          }
        }
        const client = await pool.connect();
        try {
          await client.query("begin");
          const current = await client.query<{ id: string }>(
            `select mn.id
               from memory_nodes mn
              where mn.id=$1 and mn.owner_user_id=$2
                and mn.visibility='personal'
                and mn.invalidated_at is null
                and mn.personal_deleted_at is null
                and mn.kind in ('leaf','rollup')
                and (
                  mn.summary_model is null
                  or mn.summary_structured_schema_version is distinct from $3
                  or coalesce(mn.summary_structured_json ->> 'contentEncrypted', 'false') = 'true'
                  or not coalesce(mn.summary_structured_json ? 'lexical_anchors', false)
                )
              for update skip locked`,
            [node.id, actor.userId, LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION]
          );
          if (!current.rows[0]) {
            await client.query("rollback");
            continue;
          }
          const result = await client.query<{
            id: string;
            claim_token: string;
            claim_generation: string;
            expires_at: Date;
          }>(
            `insert into lcm_summary_work_claims (
               owner_user_id,memory_node_id,work_identity,input_revision_hash,
               compatibility_contract_hash,claimant_id,claim_generation,
               claim_token,state,claimed_at,last_heartbeat_at,expires_at,
               pds_claimant_device_id,pds_claim_generation
             ) values (
               $1,$2,$3,$4,$5,$6,1,gen_random_uuid(),'active',now(),now(),
               now()+($7::bigint * interval '1 millisecond'),$8,$9
             )
             on conflict (owner_user_id,work_identity) do update set
               memory_node_id=excluded.memory_node_id,
               claimant_id=excluded.claimant_id,
               claim_generation=lcm_summary_work_claims.claim_generation+1,
               claim_token=gen_random_uuid(),
               state='active',
               claimed_at=now(),
               last_heartbeat_at=now(),
               expires_at=excluded.expires_at,
               pds_claimant_device_id=excluded.pds_claimant_device_id,
               pds_claim_generation=excluded.pds_claim_generation,
               completed_at=null,
               updated_at=now()
             where lcm_summary_work_claims.state<>'active'
                or lcm_summary_work_claims.expires_at<=now()
             returning id,claim_token,claim_generation,expires_at`,
            [
              actor.userId,
              node.id,
              workIdentity,
              inputRevisionHash,
              compatibilityContractHash,
              input.claimantId,
              leaseMs,
              pdsAuthority?.claimantDeviceId ?? null,
              pdsAuthority?.claimGeneration ?? null
            ]
          );
          const claim = result.rows[0];
          if (!claim) {
            await client.query("rollback");
            continue;
          }
          await client.query("commit");
          claims.push({
            claimId: claim.id,
            claimToken: claim.claim_token,
            claimGeneration: Number(claim.claim_generation),
            workIdentity,
            inputRevisionHash,
            compatibilityContractHash,
            leaseExpiresAt: claim.expires_at.toISOString(),
            node
          });
        } catch (error) {
          await client.query("rollback");
          throw error;
        } finally {
          client.release();
        }
      }
      return claims;
    },

    async renewLcmSummaryWorkClaim(actor, input) {
      const leaseMs = Math.min(Math.max(input.leaseMs, 30_000), 3_600_000);
      const result = await pool.query<{ expires_at: Date }>(
        `update lcm_summary_work_claims
            set last_heartbeat_at=now(),
                expires_at=now()+($5::bigint * interval '1 millisecond'),
                updated_at=now()
          where id=$1 and owner_user_id=$2 and claim_token=$3
            and claim_generation=$4 and state='active' and expires_at>now()
            and (
              pds_claimant_device_id is null
              or exists (
                select 1 from pds_semantic_work_claims pds
                 where pds.work_identity=lcm_summary_work_claims.work_identity
                   and pds.claimant_device_id=
                       lcm_summary_work_claims.pds_claimant_device_id
                   and pds.claim_generation=
                       lcm_summary_work_claims.pds_claim_generation
                   and pds.state='active' and pds.expires_at>now()
              )
            )
        returning expires_at`,
        [
          input.claimId,
          actor.userId,
          input.claimToken,
          input.claimGeneration,
          leaseMs
        ]
      );
      const renewed = result.rows[0];
      if (renewed) {
        await pool.query(
          "select pg_notify('koed_pds_local_sync','lcm_claim_heartbeat')"
        );
      }
      return renewed
        ? { leaseExpiresAt: renewed.expires_at.toISOString() }
        : null;
    },

    async getVisibleLcmNodeForSummarization(actor, nodeId) {
      const result = await pool.query<LcmNodeForSummarizationRow>(
        `
        select
          mn.id,
          mn.owner_user_id,
          mn.visibility,
          mn.kind,
          mn.depth,
          mn.summary_text,
          mn.source_items_json,
          mn.source_token_estimate,
          mn.summary_token_estimate,
          mn.summary_model,
          mn.summary_prompt_version,
          mn.summary_structured_json,
          mn.summary_structured_schema_version,
          mn.lcm_algorithm_version
        from memory_nodes mn
        where mn.id = $2
          and mn.invalidated_at is null and mn.personal_deleted_at is null
          and mn.kind in ('leaf', 'rollup')
          and mn.visibility = 'personal'
          and mn.owner_user_id = $1
        limit 1
      `,
        [actor.userId, nodeId]
      );
      const row = result.rows[0];
      return row
        ? mapLcmNodeForSummarization(
            pool,
            row,
            encryptedMemoryNodeColumns(row).size > 0
              ? await resolveMemoryNodeEncryptionProvider(row.id)
              : options.envelopeEncryptionProvider,
            hydrateLcmContextEvent
          )
        : null;
    },

    async updateLcmNodeSummary(input) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const current = await client.query<{
          id: string;
          owner_user_id: string | null;
          session_id: string | null;
          visibility: Visibility;
          kind: "leaf" | "rollup";
          depth: number;
          summary_text: string;
          source_items_json: LcmSourceItem[] | null;
          source_token_estimate: number | null;
          summary_token_estimate: number | null;
          summary_structured_json: unknown;
          summary_model: string | null;
          summary_prompt_version: string | null;
          summary_structured_schema_version: string | null;
          lcm_algorithm_version: string | null;
        }>(
          `
          select id, owner_user_id, session_id, visibility, kind, depth,
            summary_text, source_items_json, source_token_estimate,
            summary_token_estimate, summary_structured_json, summary_model,
            summary_prompt_version, summary_structured_schema_version,
            lcm_algorithm_version
          from memory_nodes
          where id = $1
            and invalidated_at is null
            and kind in ('leaf', 'rollup')
            and not exists (
              select 1
              from memory_replicas target_replica
              join local_captured_session_logical_memories target_source
                on target_source.logical_memory_id=target_replica.logical_memory_id
              where target_source.local_session_id = memory_nodes.session_id
                and target_replica.replica_role = 'target'
            )
          for update
        `,
          [input.nodeId]
        );
        const currentNode = current.rows[0];
        if (!currentNode) {
          if (input.claim) {
            throw lcmClaimError(
              "LcmSummaryClaimLostError",
              "LCM summary node is no longer eligible"
            );
          }
          await client.query("commit");
          return;
        }
        const hydratedCurrentNode = await hydrateRepositoryMemoryNodeRow(
          client,
          currentNode
        );
        if (input.claim) {
          const activeClaim = await client.query<{
            input_revision_hash: string;
            compatibility_contract_hash: string;
            work_identity: string;
            pds_claimant_device_id: string | null;
            pds_claim_generation: string | null;
          }>(
            `select input_revision_hash,compatibility_contract_hash,
                    work_identity,pds_claimant_device_id,pds_claim_generation
               from lcm_summary_work_claims
              where id=$1 and owner_user_id=$2 and memory_node_id=$3
                and claim_token=$4 and claim_generation=$5
                and state='active' and expires_at>now()
              for update`,
            [
              input.claim.claimId,
              input.claim.ownerUserId,
              input.nodeId,
              input.claim.claimToken,
              input.claim.claimGeneration
            ]
          );
          const claim = activeClaim.rows[0];
          if (
            !claim ||
            claim.compatibility_contract_hash !==
              input.claim.compatibilityContractHash
          ) {
            throw lcmClaimError(
              "LcmSummaryClaimLostError",
              "LCM summary claim is no longer active"
            );
          }
          if (claim.pds_claimant_device_id !== null) {
            const activePdsClaim = await client.query(
              `select 1 from pds_semantic_work_claims
                where work_identity=$1 and claimant_device_id=$2
                  and claim_generation=$3 and state='active'
                  and expires_at>now()
                for share`,
              [
                claim.work_identity,
                claim.pds_claimant_device_id,
                claim.pds_claim_generation
              ]
            );
            if (!activePdsClaim.rowCount) {
              throw lcmClaimError(
                "LcmSummaryClaimLostError",
                "Personal Device Sync semantic claim is no longer active"
              );
            }
          }
          const currentForSummary = await mapLcmNodeForSummarization(
            client,
            currentNode as LcmNodeForSummarizationRow,
            encryptedMemoryNodeColumns(currentNode).size > 0
              ? await resolveMemoryNodeEncryptionProvider(currentNode.id)
              : options.envelopeEncryptionProvider,
            hydrateLcmContextEvent
          );
          const currentRevisionHash =
            lcmSummaryInputRevisionHash(currentForSummary);
          if (
            currentForSummary.summaryModel !== null &&
            isAnchorAwareLcmSummary(currentForSummary.summaryStructuredJson)
          ) {
            throw lcmClaimError(
              "LcmSummaryClaimLostError",
              "LCM summary was completed by another claimant"
            );
          }
          if (
            claim.input_revision_hash !== input.claim.inputRevisionHash ||
            currentRevisionHash !== input.claim.inputRevisionHash
          ) {
            throw lcmClaimError(
              "LcmSummaryInputStaleError",
              "LCM summary input changed after the claim was acquired"
            );
          }
          const claimedStructuredSummary = structuredLcmSummarySchema.parse(
            input.summaryStructuredJson
          );
          const anchorValidation = validateLcmLexicalAnchors(
            claimedStructuredSummary.lexical_anchors,
            lcmLexicalAnchorGroundingPayloads([
              ...currentForSummary.sourceItems,
              ...(currentForSummary.contextItems ?? [])
            ])
          );
          if (anchorValidation.rejected.length > 0) {
            throw new Error(
              "Every lexical anchor must be grounded in the current LCM source"
            );
          }
        }
        const previousEmbeddingText =
          hydratedCurrentNode.summary_model === null ||
          isAnchorAwareLcmSummary(hydratedCurrentNode.summary_structured_json)
            ? lcmSummaryEmbeddingText(
                hydratedCurrentNode.summary_text,
                hydratedCurrentNode.summary_structured_json,
                { pending: hydratedCurrentNode.summary_model === null }
              )
            : null;
        const suppressPlaintextPayload =
          managedCloudPlaintextMemoryPayloadsDisabled();
        if (suppressPlaintextPayload && !options.envelopeEncryptionProvider) {
          throw new Error(
            "Envelope encryption provider is required when plaintext Memory Node storage is disabled"
          );
        }
        const summaryStructuredJsonForStorage =
          suppressPlaintextPayload &&
          input.summaryStructuredJson !== undefined &&
          input.summaryStructuredJson !== null
            ? encryptedMemoryNodeJsonMarker()
            : input.summaryStructuredJson;
        const embeddingTextChanged =
          previousEmbeddingText !==
          lcmSummaryEmbeddingText(
            input.summaryText,
            input.summaryStructuredJson,
            { pending: false }
          );

        await client.query(
          `
          update memory_nodes
          set
            summary_text = $2,
            body_text = $2,
            summary_model = $3,
            summary_prompt_version = $4,
            summary_token_estimate = $5,
            summary_structured_json = $6::jsonb,
            summary_structured_schema_version = $7,
            summary_embedding_revision = case
              when $8::boolean then gen_random_uuid()
              else summary_embedding_revision
            end,
            updated_at = now()
          where id = $1
        `,
          [
            input.nodeId,
            suppressPlaintextPayload
              ? ENCRYPTED_MEMORY_NODE_TEXT
              : input.summaryText,
            input.summaryModel,
            input.summaryPromptVersion,
            input.summaryTokenEstimate,
            summaryStructuredJsonForStorage === undefined
              ? null
              : JSON.stringify(summaryStructuredJsonForStorage),
            input.summaryStructuredSchemaVersion ?? null,
            embeddingTextChanged
          ]
        );
        if (suppressPlaintextPayload && options.envelopeEncryptionProvider) {
          await persistEncryptedMemoryNodeFields(
            client,
            options.envelopeEncryptionProvider,
            {
              ownerUserId: hydratedCurrentNode.owner_user_id!,
              visibility: hydratedCurrentNode.visibility,
              nodeId: input.nodeId,
              summaryText: input.summaryText,
              bodyText: input.summaryText,
              summaryStructuredJson: input.summaryStructuredJson
            }
          );
        }

        if (embeddingTextChanged) {
          await client.query(
            `
            update memory_embeddings
            set
              invalidated_at = now(),
              invalidation_reason = 'lcm_summary_updated'
            where memory_node_id = $1
              and invalidated_at is null
          `,
            [input.nodeId]
          );

          await client.query(
            `
            with recursive affected_ancestors(id) as (
              select parent_memory_node_id
              from memory_node_children
              where child_memory_node_id = $1
              union
              select relationship.parent_memory_node_id
              from memory_node_children relationship
              join affected_ancestors ancestor
                on relationship.child_memory_node_id = ancestor.id
            ), requeued_ancestors as (
              update memory_nodes ancestor
              set
                summary_model = null,
                summary_prompt_version = null,
                summary_token_estimate = null,
                summary_structured_json = null,
                summary_structured_schema_version = null,
                summary_embedding_revision = gen_random_uuid(),
                updated_at = now()
              from affected_ancestors affected
              where ancestor.id = affected.id
                and ancestor.kind = 'rollup'
                and ancestor.summary_model is not null
                and ancestor.invalidated_at is null
                and ancestor.personal_deleted_at is null
              returning ancestor.id
            )
            update memory_embeddings embedding
            set
              invalidated_at = now(),
              invalidation_reason = 'lcm_child_summary_updated'
            where embedding.memory_node_id in (
              select id from requeued_ancestors
            )
              and embedding.invalidated_at is null
          `,
            [input.nodeId]
          );
        }

        const generatedTitle = normalizeSessionTitle(
          input.summaryStructuredJson?.title
        );
        const sourceItems = Array.isArray(hydratedCurrentNode.source_items_json)
          ? hydratedCurrentNode.source_items_json
          : [];
        const generatedTitleSessionId = generatedTitle
          ? singleSessionIdForLcmTitle(hydratedCurrentNode.kind, sourceItems)
          : null;
        if (
          generatedTitle &&
          generatedTitleSessionId &&
          hydratedCurrentNode.owner_user_id
        ) {
          await client.query(
            `
            update sessions
            set
              metadata = metadata || jsonb_build_object(
                'threadName', $4::text,
                'threadNameSource', 'lcm',
                'threadNameGeneratedAt', now()
              ),
              updated_at = now()
            where id = $1
              and owner_user_id = $2
              and visibility = $3
              and invalidated_at is null
              and coalesce(metadata ->> 'threadNameSource', '') <> 'manual'
              and (
                metadata ->> 'threadName' is null
                or btrim(metadata ->> 'threadName') = ''
                or metadata ->> 'threadName' = coalesce(external_session_id, '')
                or metadata ->> 'threadName' = id::text
                or metadata ->> 'threadNameSource' in ('generated', 'lcm', 'provisional')
              )
          `,
            [
              generatedTitleSessionId,
              hydratedCurrentNode.owner_user_id,
              hydratedCurrentNode.visibility,
              generatedTitle
            ]
          );
        }

        if (
          hydratedCurrentNode.owner_user_id &&
          hydratedCurrentNode.session_id
        ) {
          const summaryRevisionHash = sourceHash(
            "memory_node",
            input.nodeId,
            JSON.stringify({
              summaryText: input.summaryText,
              summaryModel: input.summaryModel,
              summaryPromptVersion: input.summaryPromptVersion,
              summaryStructuredJson: input.summaryStructuredJson ?? null,
              summaryStructuredSchemaVersion:
                input.summaryStructuredSchemaVersion ?? null
            })
          );
          await client.query(
            `insert into sync_outbox_entries (
               sync_relationship_id,
               idempotency_key,
               request_hash,
               payload_manifest
             )
             select relationship.id,
                    $3,
                    $4,
                    jsonb_build_object(
                      'kind', 'summary_snapshot',
                      'sessionId', $2::uuid,
                      'originNodeId', $5::uuid
                    )
               from cross_identity_sync_relationships relationship
               join memory_replicas replica
                 on replica.id=relationship.local_replica_id
               join local_captured_session_logical_memories local_memory
                 on local_memory.logical_memory_id=relationship.logical_memory_id
                and local_memory.local_session_id=$2
                and local_memory.owner_user_id=$1
              where relationship.side='source'
                and relationship.local_user_id=$1
                and relationship.revoked_at is null
                and relationship.state not in ('paused','failed','revoked','purge_pending')
             on conflict (sync_relationship_id,idempotency_key) do nothing`,
            [
              hydratedCurrentNode.owner_user_id,
              hydratedCurrentNode.session_id,
              `summary:${input.nodeId}:${summaryRevisionHash}`,
              summaryRevisionHash,
              input.nodeId
            ]
          );
        }

        if (input.claim) {
          const completed = await client.query(
            `update lcm_summary_work_claims
                set state='completed',completed_at=now(),updated_at=now()
              where id=$1 and owner_user_id=$2 and claim_token=$3
                and claim_generation=$4 and state='active' and expires_at>now()`,
            [
              input.claim.claimId,
              input.claim.ownerUserId,
              input.claim.claimToken,
              input.claim.claimGeneration
            ]
          );
          if (completed.rowCount !== 1) {
            throw lcmClaimError(
              "LcmSummaryClaimLostError",
              "LCM summary claim expired before completion"
            );
          }
        }

        if (
          hydratedCurrentNode.visibility === "personal" &&
          hydratedCurrentNode.owner_user_id &&
          hydratedCurrentNode.session_id
        ) {
          await wakeHistoricalImportForSessionProgress(
            client,
            hydratedCurrentNode.owner_user_id,
            { sessionId: hydratedCurrentNode.session_id }
          );
        }
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },

    async upsertSourceEmbedding(input) {
      const embeddingTable = embeddingTableForDimensions(input.dimensions);
      if (input.vector.length !== input.dimensions) {
        throw new Error(
          `Expected ${input.dimensions} vector values, received ${input.vector.length}`
        );
      }
      const sourceText = input.sourceText ?? input.source.text;
      const suppressPlaintextPayload =
        managedCloudPlaintextMemoryPayloadsDisabled();
      if (suppressPlaintextPayload && !options.envelopeEncryptionProvider) {
        throw new Error(
          "Envelope encryption provider is required when plaintext embedding source text storage is disabled"
        );
      }
      if (suppressPlaintextPayload && !input.source.ownerUserId) {
        throw new Error(
          "Embedding source owner is required when plaintext embedding source text storage is disabled"
        );
      }
      const sourceTextForStorage = suppressPlaintextPayload
        ? ENCRYPTED_EMBEDDING_SOURCE_TEXT
        : sourceText;

      const client = await pool.connect();
      try {
        await client.query("begin");
        await assertCurrentEmbeddingSourceRevision(client, input.source);
        const embedding = await client.query<{ id: string; inserted: boolean }>(
          `
          insert into memory_embeddings (
            memory_node_id,
            memory_event_id,
            message_id,
            curated_memory_assertion_id,
            owner_user_id,
            visibility,
            embedding_model,
            embedding_dimensions,
            embedding_version,
            source_hash,
            source_chunk_index,
            source_chunk_count,
            source_text,
            model_artifact_hash,
            tokenizer,
            input_transform,
            pooling,
            normalization,
            embedding_source_content_hash,
            embedding_input_hash
          )
          values (
            case when $1 = 'memory_node' then $2::uuid else null end,
            case when $1 = 'memory_event' then $2::uuid else null end,
            case when $1 = 'message' then $2::uuid else null end,
            case when $1 = 'curated_memory' then $2::uuid else null end,
            $3,
            $4,
            $5,
            $6,
            $7,
            $8,
            $9,
            $10,
            $11,
            $12,
            $13,
            $14,
            $15,
            $16,
            $17,
            $18
          )
          on conflict do nothing
          returning id, true as inserted
        `,
          [
            input.source.sourceType,
            input.source.sourceId,
            input.source.ownerUserId,
            input.source.visibility,
            input.model,
            input.dimensions,
            input.version,
            input.source.sourceHash,
            input.chunkIndex ?? 0,
            input.chunkCount ?? 1,
            sourceTextForStorage,
            input.modelArtifactHash,
            input.tokenizer,
            input.inputTransform,
            input.pooling,
            input.normalization,
            createHash("sha256")
              .update(input.source.text, "utf8")
              .digest("base64url"),
            createHash("sha256").update(sourceText, "utf8").digest("base64url")
          ]
        );

        let id = embedding.rows[0]?.id;
        const inserted = Boolean(embedding.rows[0]?.inserted);
        if (!id) {
          const existing = await client.query<{ id: string }>(
            `
            select id
            from memory_embeddings
            where invalidated_at is null
              and embedding_model = $1
              and embedding_dimensions = $2
              and embedding_version = $3
              and source_hash = $4
              and source_chunk_index = $7
              and (
                ($5 = 'memory_node' and memory_node_id = $6::uuid)
                or ($5 = 'memory_event' and memory_event_id = $6::uuid)
                or ($5 = 'message' and message_id = $6::uuid)
                or ($5 = 'curated_memory' and curated_memory_assertion_id = $6::uuid)
              )
            limit 1
          `,
            [
              input.model,
              input.dimensions,
              input.version,
              input.source.sourceHash,
              input.source.sourceType,
              input.source.sourceId,
              input.chunkIndex ?? 0
            ]
          );
          id = existing.rows[0]?.id;
        }

        if (!id) {
          throw new Error("Could not create or locate embedding record");
        }
        if (suppressPlaintextPayload && options.envelopeEncryptionProvider) {
          await client.query(
            `
            update memory_embeddings
            set source_text = $2
            where id = $1
          `,
            [id, ENCRYPTED_EMBEDDING_SOURCE_TEXT]
          );
          await upsertEncryptedFieldPayloadWithClient(
            client,
            { userId: input.source.ownerUserId! },
            options.envelopeEncryptionProvider,
            {
              sourceTable: "memory_embeddings",
              sourceId: id,
              sourceColumn: "source_text",
              plaintext: sourceText,
              visibility: input.source.visibility,
              rowFamily: "memory_embedding",
              scope: {
                tenantId: input.source.ownerUserId!,
                objectClass: "memory_embedding"
              },
              aad: {
                sourceType: input.source.sourceType,
                sourceId: input.source.sourceId,
                chunkIndex: input.chunkIndex ?? 0
              }
            }
          );
        }

        await client.query(
          `
          insert into ${embeddingTable} (memory_embedding_id, embedding)
          values ($1, $2::vector)
          on conflict (memory_embedding_id) do nothing
        `,
          [id, vectorLiteral(input.vector)]
        );

        await client.query("commit");
        return { id, inserted };
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },

    async replaceSourceEmbeddings(input) {
      const embeddingTable = embeddingTableForDimensions(input.dimensions);
      const expectedCount = input.chunks[0]?.chunkCount ?? 0;
      if (
        expectedCount < 1 ||
        input.chunks.length !== expectedCount ||
        input.chunks.some(
          (chunk, index) =>
            chunk.chunkCount !== expectedCount ||
            chunk.chunkIndex !== index ||
            chunk.vector.length !== input.dimensions ||
            !Number.isSafeInteger(chunk.inputTokenCount) ||
            chunk.inputTokenCount < 0 ||
            chunk.vector.some((value) => !Number.isFinite(value))
        )
      ) {
        throw new Error("Embedding chunks must form one complete ordered set");
      }
      const suppressPlaintextPayload =
        managedCloudPlaintextMemoryPayloadsDisabled();
      if (suppressPlaintextPayload && !options.envelopeEncryptionProvider) {
        throw new Error(
          "Envelope encryption provider is required when plaintext embedding source text storage is disabled"
        );
      }
      if (suppressPlaintextPayload && !input.source.ownerUserId) {
        throw new Error(
          "Embedding source owner is required when plaintext embedding source text storage is disabled"
        );
      }

      const sourceContentHash = createHash("sha256")
        .update(input.source.text, "utf8")
        .digest("base64url");
      const inputHashes = input.chunks.map((chunk) =>
        createHash("sha256")
          .update(chunk.sourceText, "utf8")
          .digest("base64url")
      );
      const client = await pool.connect();
      try {
        await client.query("begin");
        if (input.hostedPersonalAuthority) {
          if (
            input.source.ownerUserId !==
            input.hostedPersonalAuthority.ownerUserId
          ) {
            throw Object.assign(
              new Error("Hosted Personal semantic authority owner changed"),
              { statusCode: 409 }
            );
          }
          const authority = await client.query<{
            enabled: boolean;
            target_upstream_id: string | null;
            mode: string;
            updated_at: Date;
          }>(
            `select enabled, target_upstream_id, mode, updated_at
               from personal_source_replication_policies
              where owner_user_id=$1
              for share`,
            [input.hostedPersonalAuthority.ownerUserId]
          );
          const current = authority.rows[0];
          if (
            !current?.enabled ||
            current.mode !== "hosted_personal" ||
            current.target_upstream_id !==
              input.hostedPersonalAuthority.targetUpstreamId ||
            current.updated_at.toISOString() !==
              input.hostedPersonalAuthority.policyUpdatedAt
          ) {
            throw Object.assign(
              new Error(
                "Hosted Personal semantic authority changed before artifact acceptance"
              ),
              { statusCode: 409 }
            );
          }
        }
        await assertCurrentEmbeddingSourceRevision(client, input.source, {
          requirePortableRevision: Boolean(
            input.hostedPersonalAuthority || input.workFence
          )
        });
        await client.query(
          "select pg_advisory_xact_lock(hashtextextended($1, 0))",
          [
            `embedding-set:${input.source.sourceType}:${input.source.sourceId}:${input.model}:${input.dimensions}:${input.version}`
          ]
        );
        const existing = await client.query<{ ids: string[] }>(
          `
            select array_agg(id order by source_chunk_index) as ids
            from memory_embeddings
            where invalidated_at is null
              and ${
                input.hostedPersonalAuthority
                  ? "embedding_model = $1 and embedding_dimensions = $2 and embedding_version = $3"
                  : localEmbeddingMatchSql("", 1, "work")
              }
              and source_hash = $4
              and source_chunk_count = $5
              and (embedding_model = $1 or (
                owner_user_id = $8::uuid and embedding_source_content_hash = $9
                and embedding_input_hash = ($10::text[])[source_chunk_index + 1]
                and personal_deleted_at is null
              ))
              and (
                ($6 = 'memory_node' and memory_node_id = $7::uuid)
                or ($6 = 'memory_event' and memory_event_id = $7::uuid)
                or ($6 = 'message' and message_id = $7::uuid)
                or ($6 = 'curated_memory' and curated_memory_assertion_id = $7::uuid)
              )
            group by embedding_model, pds_embedding_receipt->>'artifactId'
            having count(*) = $5 and count(distinct source_chunk_index) = $5
              and min(source_chunk_index) = 0 and max(source_chunk_index) = $5 - 1
            order by (embedding_model = $1) desc
            limit 1
          `,
          [
            input.model,
            input.dimensions,
            input.version,
            input.source.sourceHash,
            expectedCount,
            input.source.sourceType,
            input.source.sourceId,
            input.source.ownerUserId,
            sourceContentHash,
            inputHashes
          ]
        );
        if (existing.rows[0]) {
          await client.query("commit");
          return {
            ids: existing.rows[0].ids,
            inserted: false
          };
        }

        // Replacing an incomplete set only supersedes that exact producer.
        // A compatibility rule cannot authorise invalidating another result.
        await client.query(
          `
            update memory_embeddings
            set invalidated_at = now(),
                invalidation_reason = 'embedding_set_replaced'
            where invalidated_at is null
              and embedding_model = $1 and embedding_dimensions = $2 and embedding_version = $3
              and (
                ($4 = 'memory_node' and memory_node_id = $5::uuid)
                or ($4 = 'memory_event' and memory_event_id = $5::uuid)
                or ($4 = 'message' and message_id = $5::uuid)
                or ($4 = 'curated_memory' and curated_memory_assertion_id = $5::uuid)
              )
          `,
          [
            input.model,
            input.dimensions,
            input.version,
            input.source.sourceType,
            input.source.sourceId
          ]
        );

        const ids: string[] = [];
        for (const chunk of input.chunks) {
          const sourceTextForStorage = suppressPlaintextPayload
            ? ENCRYPTED_EMBEDDING_SOURCE_TEXT
            : chunk.sourceText;
          const embedding = await client.query<{ id: string }>(
            `
              insert into memory_embeddings (
                memory_node_id,
                memory_event_id,
                message_id,
                curated_memory_assertion_id,
                owner_user_id,
                visibility,
                embedding_model,
                embedding_dimensions,
                embedding_version,
                source_hash,
                source_chunk_index,
                source_chunk_count,
                input_token_count,
                source_text,
                model_artifact_hash,
                tokenizer,
                input_transform,
                pooling,
                normalization,
                embedding_source_content_hash,
                embedding_input_hash, local_processing_contract
              )
              values (
                case when $1 = 'memory_node' then $2::uuid else null end,
                case when $1 = 'memory_event' then $2::uuid else null end,
                case when $1 = 'message' then $2::uuid else null end,
                case when $1 = 'curated_memory' then $2::uuid else null end,
                $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                $13, $14, $15, $16, $17, $18, $19, $20
              )
              returning id
            `,
            [
              input.source.sourceType,
              input.source.sourceId,
              input.source.ownerUserId,
              input.source.visibility,
              input.model,
              input.dimensions,
              input.version,
              input.source.sourceHash,
              chunk.chunkIndex,
              chunk.chunkCount,
              chunk.inputTokenCount,
              sourceTextForStorage,
              input.modelArtifactHash,
              input.tokenizer,
              input.inputTransform,
              input.pooling,
              input.normalization,
              sourceContentHash,
              inputHashes[chunk.chunkIndex],
              input.hostedPersonalAuthority
                ? null
                : (input.localProcessingContract ?? null)
            ]
          );
          const id = embedding.rows[0]?.id;
          if (!id) {
            throw new Error("Could not create embedding chunk");
          }
          ids.push(id);
          if (suppressPlaintextPayload && options.envelopeEncryptionProvider) {
            await upsertEncryptedFieldPayloadWithClient(
              client,
              { userId: input.source.ownerUserId! },
              options.envelopeEncryptionProvider,
              {
                sourceTable: "memory_embeddings",
                sourceId: id,
                sourceColumn: "source_text",
                plaintext: chunk.sourceText,
                visibility: input.source.visibility,
                rowFamily: "memory_embedding",
                scope: {
                  tenantId: input.source.ownerUserId!,
                  objectClass: "memory_embedding"
                },
                aad: {
                  sourceType: input.source.sourceType,
                  sourceId: input.source.sourceId,
                  chunkIndex: chunk.chunkIndex
                }
              }
            );
          }
          await client.query(
            `
              insert into ${embeddingTable} (memory_embedding_id, embedding)
              values ($1, $2::vector)
            `,
            [id, vectorLiteral(chunk.vector)]
          );
        }
        if (input.source.sourceType === "memory_event") {
          await client.query(
            "select pg_notify('koed_pds_local_sync','embedding_ready')"
          );
          if (
            input.source.visibility === "personal" &&
            input.source.ownerUserId
          ) {
            await wakeHistoricalImportForSessionProgress(
              client,
              input.source.ownerUserId,
              { memoryEventId: input.source.sourceId }
            );
          }
        }
        if (input.workFence !== undefined) {
          const fence = await embeddingWorkFence(
            client,
            input.source,
            {
              artifactClass: "memory_embedding/v1",
              modelKey: input.model,
              modelArtifactHash: input.modelArtifactHash,
              dimensions: String(input.dimensions),
              tokenizer: input.tokenizer,
              inputTransform: input.inputTransform,
              pooling: input.pooling,
              normalization: input.normalization,
              embeddingVersion: input.version
            },
            true
          );
          if (fence.digest !== input.workFence)
            throw new Error(
              "Embedding work authority changed during inference"
            );
        }
        await client.query("commit");
        return { ids, inserted: true };
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },

    async getPersonalNoteMemoryEvent(actor, noteId) {
      if (!uuidPattern.test(noteId)) {
        throw new TypeError("noteId must be a UUID");
      }
      const result = await pool.query<{
        id: string;
        owner_user_id: string;
        visibility: Visibility;
        event_type: string;
        source_runtime: SourceRuntime | null;
        capture_method: CaptureMethod;
        source_event_time: Date | null;
        source_sequence: number | string | null;
        captured_at: Date;
        created_at: Date;
        invalidated_at: Date | null;
        invalidation_reason: string | null;
      }>(
        `select memory_events.id,memory_events.owner_user_id,
                memory_events.visibility,memory_events.event_type,
                memory_events.source_runtime,
                memory_events.capture_method,
                memory_events.source_event_time,
                memory_events.source_sequence,
                memory_events.captured_at,
                memory_events.created_at,
                memory_events.invalidated_at,
                memory_events.invalidation_reason
           from personal_notes note
           join personal_note_revisions revision
             on revision.note_id=note.id
            and revision.owner_user_id=note.owner_user_id
            and revision.revision=note.current_revision
           join memory_events on memory_events.id=revision.memory_event_id
          where note.id=$2
            and note.owner_user_id=$1
            and note.lifecycle='active'
            and revision.projection_state='available'
            and memory_events.owner_user_id=$1
            and memory_events.visibility='personal'
            and memory_events.session_id is null
            and memory_events.invalidated_at is null
          limit 1`,
        [actor.userId, noteId]
      );
      const row = result.rows[0];
      if (!row) return null;
      const payload = await decryptAuthorizedMemoryEventPayload(
        pool,
        await resolveMemoryEventEncryptionProvider(row.id),
        { ownerUserId: actor.userId, memoryEventId: row.id }
      );
      if (
        !payload ||
        payload.rawEventType !== "personal_note_revision" ||
        payload.metadata?.semanticUnitType !== "personal_note" ||
        payload.metadata?.personalNoteId !== noteId
      ) {
        return null;
      }
      return mapLcmGraphEvent({
        ...row,
        actor: payload.actor ?? null,
        event_type: payload.rawEventType,
        model: null,
        project_id: null,
        project_name: null,
        project_path: null,
        session_id: null,
        thread_id: null,
        thread_name: null,
        content: payload.content ?? null,
        metadata: payload.metadata,
        linked_node_ids: [],
        includeContent: true,
        includeRaw: false
      });
    },

    async getPersonalNoteRevisionMemoryEvent(actor, input) {
      if (!uuidPattern.test(input.noteId)) {
        throw new TypeError("noteId must be a UUID");
      }
      if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
        throw new TypeError("revision must be a positive safe integer");
      }
      const result = await pool.query<{
        id: string;
        owner_user_id: string;
        visibility: Visibility;
        event_type: string;
        source_runtime: SourceRuntime | null;
        capture_method: CaptureMethod;
        source_event_time: Date | null;
        source_sequence: number | string | null;
        captured_at: Date;
        created_at: Date;
        invalidated_at: Date | null;
        invalidation_reason: string | null;
      }>(
        `select memory_events.id,memory_events.owner_user_id,
                memory_events.visibility,memory_events.event_type,
                memory_events.source_runtime,
                memory_events.capture_method,
                memory_events.source_event_time,
                memory_events.source_sequence,
                memory_events.captured_at,
                memory_events.created_at,
                memory_events.invalidated_at,
                memory_events.invalidation_reason
           from personal_notes note
           join personal_note_revisions revision
             on revision.note_id=note.id
            and revision.owner_user_id=note.owner_user_id
            and revision.revision=$3
           join memory_events on memory_events.id=revision.memory_event_id
          where note.id=$2
            and note.owner_user_id=$1
            and note.lifecycle='active'
            and revision.projection_state in ('available','superseded')
            and memory_events.owner_user_id=$1
            and memory_events.visibility='personal'
            and memory_events.session_id is null
          limit 1`,
        [actor.userId, input.noteId, input.revision]
      );
      const row = result.rows[0];
      if (!row) return null;
      const payload = await decryptAuthorizedMemoryEventPayload(
        pool,
        await resolveMemoryEventEncryptionProvider(row.id),
        { ownerUserId: actor.userId, memoryEventId: row.id }
      );
      if (
        !payload ||
        payload.rawEventType !== "personal_note_revision" ||
        payload.metadata?.semanticUnitType !== "personal_note" ||
        payload.metadata?.personalNoteId !== input.noteId ||
        payload.metadata?.personalNoteRevision !== input.revision
      ) {
        return null;
      }
      return mapLcmGraphEvent({
        ...row,
        actor: payload.actor ?? null,
        event_type: payload.rawEventType,
        model: null,
        project_id: null,
        project_name: null,
        project_path: null,
        session_id: null,
        thread_id: null,
        thread_name: null,
        content: payload.content ?? null,
        metadata: payload.metadata,
        linked_node_ids: [],
        includeContent: true,
        includeRaw: false
      });
    },

    createMemoryEvent: (actor, input) => writeMemoryEvent(actor, input),

    async searchMemoryNodes(actor, input) {
      const projected = projectPersonalSelectionQuery(actor.userId, input);
      input = projected.input;
      const personalSourceSelection = projected.selection;
      if (input.personalSelection)
        input = {
          ...input,
          repositoryContext: input.personalSelection.callerRepositoryContext
        };
      const visibility = input.scope;
      const searchDomain = input.searchDomain ?? "global";
      if (searchDomain === "session" && !input.sessionId) {
        throw new Error("Session-scoped memory search requires sessionId");
      }
      if (
        searchDomain === "project" &&
        !input.projectId &&
        !personalSourceSelection.namedProjectIds?.length
      ) {
        throw new Error("Project-scoped memory search requires projectId");
      }
      const parsedRepositoryContext = repositoryIdentitySchema
        .nullable()
        .safeParse(input.repositoryContext ?? null);
      const repositoryContext =
        searchDomain === "global" &&
        parsedRepositoryContext.success &&
        parsedRepositoryContext.data?.kind !== "unresolved"
          ? parsedRepositoryContext.data
          : null;
      const currentRepositoryScope =
        repositoryContext && input.maxSearchPasses !== 1
          ? repositoryScopeId(repositoryContext)
          : null;
      let searchPasses = 1,
        globalCandidateCount = 0,
        currentRepositoryCandidateCount = 0;
      const requestedParentNodeIds = input.parentNodeIds?.filter(Boolean) ?? [];
      const visibleParentNodeIds = requestedParentNodeIds.length
        ? (
            await this.listLcmGraphNodes(actor, {
              personalSelection: input.personalSelection,
              projectId: input.projectId,
              sessionId: input.sessionId,
              nodeIds: requestedParentNodeIds,
              limit: requestedParentNodeIds.length
            })
          ).map((node) => node.id)
        : [];
      const requestedLimit = input.limit ?? 10;
      const now = new Date();
      const sourceAfter = input.recentDays
        ? new Date(now.getTime() - input.recentDays * 24 * 60 * 60 * 1000)
        : input.sourceAfter
          ? new Date(input.sourceAfter)
          : null;
      const sourceBefore = input.sourceBefore
        ? new Date(input.sourceBefore)
        : null;
      if (
        input.recentDays !== undefined &&
        (input.sourceAfter !== undefined || input.sourceBefore !== undefined)
      ) {
        throw new Error(
          "recentDays cannot be combined with explicit sourceAfter/sourceBefore bounds"
        );
      }
      if (sourceAfter && Number.isNaN(sourceAfter.getTime())) {
        throw new Error("sourceAfter must be a valid timestamp");
      }
      if (sourceBefore && Number.isNaN(sourceBefore.getTime())) {
        throw new Error("sourceBefore must be a valid timestamp");
      }
      if (sourceAfter && sourceBefore && sourceAfter >= sourceBefore) {
        throw new Error("sourceAfter must be earlier than sourceBefore");
      }
      const temporalFilter =
        input.recentDays || sourceAfter || sourceBefore
          ? {
              recentDays: input.recentDays,
              sourceAfter: sourceAfter?.toISOString(),
              sourceBefore: sourceBefore?.toISOString()
            }
          : undefined;
      let embeddingMetadata = defaultRetrievalMetadata({
        temporalFilter
      });

      type VectorRow = {
        id: string;
        embedding_id: string | null;
        source_type:
          | "memory_node"
          | "memory_event"
          | "message"
          | "curated_memory";
        source_id: string;
        owner_user_id: string | null;
        retrieval_stage: RetrievalStageName;
        parent_node_ids: string[] | null;
        has_out_of_window_sources: boolean;
        filtered_source_items: Array<{
          createdAt?: string;
          text?: string;
          projectName?: string | null;
          projectPath?: string | null;
        }> | null;
        visibility: Visibility;
        encrypted_text_source: "embedding" | "node" | null;
        summary_text: string;
        summary_structured_json: unknown;
        lexical_anchors: string[] | null;
        lcm_summary_model: string | null;
        lcm_summary_pending: boolean;
        source_generation: string | number | null;
        occurred_at: Date | null;
        score: number;
        created_at: Date;
        embedding_model: string | null;
        embedding_dimensions: number | null;
        source_chunk_index: number;
        source_chunk_count: number;
        repository_contexts?: unknown[];
        selected_repository_contexts?: unknown[];
        source_link_count?: number;
        candidate_pool?: "global" | "current";
        observed_references?: MemorySearchResult["citation"][];
        summary_representation?: "complete_summary" | "filtered_sources";
      };
      type StageResult = {
        name: RetrievalStageName;
        rows: VectorRow[];
        durationMs: number;
        candidateRetryDurationMs?: number;
        parentNodeIds?: string[];
        cancelled?: true;
      };
      const stageDiagnostics: NonNullable<RetrievalMetadata["stages"]> = [];
      const stagePriority: Record<RetrievalStageName, number> = {
        rollup_search: 5,
        scoped_leaf_search: 4,
        leaf_search: 3,
        curated_memory_search: 3,
        fresh_pending_search: 2,
        raw_fallback_search: 1
      };
      const stageWeight: Record<RetrievalStageName, number> = {
        rollup_search: 1.1,
        scoped_leaf_search: 1.05,
        leaf_search: 1,
        curated_memory_search: 1,
        fresh_pending_search: 0.95,
        raw_fallback_search: 0.7
      };
      const stageCandidateLimit = (name: string, fallback: number): number =>
        positiveIntEnv(name, fallback);
      const rollupCandidateLimit = stageCandidateLimit(
        "MEMORY_RAG_ROLLUP_CANDIDATE_LIMIT",
        Math.max(requestedLimit, 20)
      );
      const leafCandidateLimit = stageCandidateLimit(
        "MEMORY_RAG_LEAF_CANDIDATE_LIMIT",
        Math.max(requestedLimit * 2, 20)
      );
      const freshCandidateLimit = stageCandidateLimit(
        "MEMORY_RAG_FRESH_EVENT_CANDIDATE_LIMIT",
        Math.max(requestedLimit, 20)
      );
      const rawCandidateLimit = stageCandidateLimit(
        "MEMORY_RAG_RAW_FALLBACK_CANDIDATE_LIMIT",
        Math.max(requestedLimit, 20)
      );
      const curatedMemoryCandidateLimit = stageCandidateLimit(
        "MEMORY_RAG_CURATED_MEMORY_CANDIDATE_LIMIT",
        Math.max(requestedLimit, 20)
      );
      const rollupResultLimit = stageCandidateLimit(
        "MEMORY_RAG_ROLLUP_RESULT_LIMIT",
        Math.max(1, Math.min(requestedLimit, 5))
      );
      const scopedLeafCandidateLimit = stageCandidateLimit(
        "MEMORY_RAG_SCOPED_LEAF_CANDIDATE_LIMIT",
        Math.max(requestedLimit * 2, 20)
      );
      const rawFallbackEnabled =
        process.env.MEMORY_RAG_RAW_FALLBACK_ENABLED?.trim().toLowerCase() !==
        "false";
      const scoreThresholds: Record<RetrievalStageName, number> = {
        rollup_search: nonNegativeFloatEnv("MEMORY_RAG_ROLLUP_MIN_SCORE", 0),
        scoped_leaf_search: nonNegativeFloatEnv(
          "MEMORY_RAG_SCOPED_LEAF_MIN_SCORE",
          nonNegativeFloatEnv("MEMORY_RAG_LEAF_MIN_SCORE", 0)
        ),
        leaf_search: nonNegativeFloatEnv("MEMORY_RAG_LEAF_MIN_SCORE", 0),
        curated_memory_search: nonNegativeFloatEnv(
          "MEMORY_RAG_CURATED_MEMORY_MIN_SCORE",
          0
        ),
        fresh_pending_search: nonNegativeFloatEnv(
          "MEMORY_RAG_FRESH_EVENT_MIN_SCORE",
          0
        ),
        raw_fallback_search: nonNegativeFloatEnv(
          "MEMORY_RAG_RAW_FALLBACK_MIN_SCORE",
          0
        )
      };
      const stageMaxAllowed: Record<RetrievalStageName, number> = {
        rollup_search: rollupCandidateLimit,
        scoped_leaf_search: scopedLeafCandidateLimit,
        leaf_search: leafCandidateLimit,
        curated_memory_search: curatedMemoryCandidateLimit,
        fresh_pending_search: freshCandidateLimit,
        raw_fallback_search: rawCandidateLimit
      };
      const requestedStage =
        input.retrievalStage && input.retrievalStage !== "score_scan"
          ? input.retrievalStage
          : null;
      const scanOnly = input.retrievalStage === "score_scan";
      const vectorRows: VectorRow[] = [];
      let databaseReads = requestedParentNodeIds.length > 0 ? 1 : 0;
      let hydrationCount = 0;
      let hydrationBytes = 0;
      let decryptCount = 0;
      let decryptBytes = 0;
      const measuredByteLength = (value: unknown): number =>
        Buffer.byteLength(
          typeof value === "string" ? value : JSON.stringify(value ?? null),
          "utf8"
        );
      const filteredNodeSourceText = (
        items: VectorRow["filtered_source_items"]
      ): string | null => {
        if (!Array.isArray(items) || items.length === 0) {
          return null;
        }
        const lines = items
          .map((item) => {
            const text = presentMemoryText(item.text ?? "", {
              project_name: item.projectName ?? null,
              project_path: item.projectPath ?? null
            });
            if (!text || text === "Captured memory.") {
              return null;
            }
            return item.createdAt ? `[${item.createdAt}] ${text}` : text;
          })
          .filter((line): line is string => Boolean(line));
        return lines.length > 0 ? lines.join("\n") : null;
      };
      const selectStageRowsForEvidence = (
        stage: RetrievalStageName,
        rows: VectorRow[]
      ): VectorRow[] => {
        if (stage === "rollup_search" && !requestedStage) {
          return searchDomain === "global"
            ? [...rows]
                .sort((a, b) => {
                  const preference = (row: VectorRow) => {
                    const affinity = classifyRepositoryEvidence(
                      row.repository_contexts,
                      repositoryContext
                    );
                    return (
                      Number(row.score) * stageWeight[stage] +
                      affinity.repositoryBonus +
                      affinity.branchBonus
                    );
                  };
                  return preference(b) - preference(a);
                })
                .slice(0, rollupResultLimit)
            : rows.slice(0, rollupResultLimit);
        }
        return rows;
      };
      const primaryEvidenceRows = (
        rowsByStage: (stage: RetrievalStageName) => VectorRow[]
      ) => [
        ...selectStageRowsForEvidence(
          "rollup_search",
          rowsByStage("rollup_search")
        ),
        ...rowsByStage("scoped_leaf_search"),
        ...rowsByStage("leaf_search"),
        ...rowsByStage("curated_memory_search"),
        ...rowsByStage("fresh_pending_search")
      ];
      const aboveThreshold = (stage: StageResult) =>
        stage.rows.filter(
          (row) => Number(row.score) >= scoreThresholds[stage.name]
        );
      const searchResultText = (row: VectorRow) =>
        (row.source_type === "memory_node"
          ? row.summary_text
          : codexIdePromptUserText(row.summary_text)
        ).trim();
      const searchResultKey = (row: VectorRow, text: string) =>
        searchDomain === "global" || row.source_type === "memory_node"
          ? canonicalGlobalCandidateKey(row)
          : input.includeEventContext || !text
            ? `${row.source_type}:${row.source_id}`
            : `${row.visibility}:${text.toLowerCase()}`;
      const hydrateSearchRows = async (
        rows: VectorRow[],
        read: DatabaseRead
      ): Promise<VectorRow[]> => {
        hydrationCount += rows.length;
        const authorizedRaw = await authorizedPersonalRawEvidence(
          read,
          personalSourceSelection,
          rows,
          sourceAfter,
          sourceBefore
        );
        if (
          rows.some(
            (row) =>
              row.source_type === "memory_event" ||
              row.source_type === "message"
          )
        )
          databaseReads += 1;
        const authorizedDerived = await authorizedPersonalDerivedEvidence(
          read,
          personalSourceSelection,
          rows,
          sourceAfter,
          sourceBefore,
          false,
          true,
          { correlatedApprovalLookup: searchDomain === "session" }
        );
        if (
          rows.some(
            (row) =>
              row.source_type === "memory_node" ||
              row.source_type === "curated_memory"
          )
        )
          databaseReads += 1;
        const hydratedRows = await Promise.all(
          rows.map(async (row) => {
            if (
              (row.source_type === "memory_event" ||
                row.source_type === "message") &&
              !authorizedRaw.has(`${row.source_type}:${row.source_id}`)
            )
              return null;
            if (
              (row.source_type === "memory_node" ||
                row.source_type === "curated_memory") &&
              !authorizedDerived.has(`${row.source_type}:${row.source_id}`)
            )
              return null;
            if (
              row.source_type === "memory_node" &&
              authorizedDerived.get(`memory_node:${row.source_id}`) === false
            ) {
              const expanded = await this.expandMemoryNode(
                row.source_id,
                actor,
                {
                  searchDomain,
                  sessionId: input.sessionId,
                  projectId: input.projectId,
                  personalSelection: input.personalSelection,
                  sourceAfter: sourceAfter?.toISOString(),
                  sourceBefore: sourceBefore?.toISOString()
                }
              );
              databaseReads += 4 + Number(expanded.sources.length > 0);
              const outline = filteredNodeSourceText(
                expanded.sourceItems
                  .filter(
                    (item) =>
                      item.kind === "memory_event" ||
                      item.kind === "message" ||
                      item.kind === "conversation_item"
                  )
                  .map((item) => ({
                    createdAt: item.createdAt,
                    text: item.text
                  }))
              );
              if (!outline) return null;
              hydrationBytes += measuredByteLength(outline);
              return {
                ...row,
                summary_text: outline,
                summary_representation: "filtered_sources" as const,
                summary_structured_json: null,
                lexical_anchors: null,
                lcm_summary_model: null,
                lcm_summary_pending: true
              };
            }
            let hydrated = row;
            if (row.encrypted_text_source === "embedding") {
              if (!row.embedding_id) {
                throw new Error(
                  "Encrypted embedding source text is missing its embedding id"
                );
              }
              if (!options.envelopeEncryptionProvider) {
                throw new Error(
                  "Envelope encryption provider is required to search encrypted embedding source text"
                );
              }
              const sourceText = await decryptAuthorizedEncryptedFieldPayload(
                read,
                options.envelopeEncryptionProvider,
                {
                  ownerUserId: row.owner_user_id,
                  sourceTable: "memory_embeddings",
                  sourceId: row.embedding_id,
                  sourceColumn: "source_text"
                }
              );
              decryptCount += 1;
              decryptBytes += measuredByteLength(sourceText);
              if (typeof sourceText !== "string") {
                throw new Error(
                  "Encrypted embedding source_text companion is invalid"
                );
              }
              hydrated = {
                ...row,
                summary_text: sourceText
              };
            }
            if (row.encrypted_text_source === "node") {
              if (!options.envelopeEncryptionProvider) {
                throw new Error(
                  "Envelope encryption provider is required to search encrypted Memory Nodes"
                );
              }
              const summaryText = await decryptAuthorizedEncryptedFieldPayload(
                read,
                options.envelopeEncryptionProvider,
                {
                  ownerUserId: hydrated.owner_user_id,
                  sourceTable: "memory_nodes",
                  sourceId: hydrated.source_id,
                  sourceColumn: "summary_text"
                }
              );
              decryptCount += 1;
              decryptBytes += measuredByteLength(summaryText);
              if (typeof summaryText !== "string") {
                throw new Error(
                  "Encrypted Memory Node summary_text is invalid"
                );
              }
              hydrated = {
                ...hydrated,
                summary_text: summaryText
              };
            }
            if (hydrated.source_type !== "memory_node") {
              hydrationBytes += measuredByteLength(hydrated.summary_text);
              return hydrated;
            }
            let structuredSummary = hydrated.summary_structured_json;
            if (isEncryptedMemoryNodeJsonMarker(structuredSummary)) {
              if (!options.envelopeEncryptionProvider) {
                throw new Error(
                  "Envelope encryption provider is required to search encrypted Memory Nodes"
                );
              }
              structuredSummary = await decryptAuthorizedEncryptedFieldPayload(
                read,
                options.envelopeEncryptionProvider,
                {
                  ownerUserId: hydrated.owner_user_id,
                  sourceTable: "memory_nodes",
                  sourceId: hydrated.source_id,
                  sourceColumn: "summary_structured_json"
                }
              );
              decryptCount += 1;
              decryptBytes += measuredByteLength(structuredSummary);
            }
            const parsed =
              structuredLcmSummarySchema.safeParse(structuredSummary);
            if (!parsed.success && hydrated.lcm_summary_model) {
              return null;
            }
            const result = {
              ...hydrated,
              summary_representation:
                hydrated.summary_representation ?? "complete_summary",
              summary_structured_json: structuredSummary,
              lexical_anchors: parsed.success
                ? parsed.data.lexical_anchors
                : null
            };
            hydrationBytes +=
              measuredByteLength(result.summary_text) +
              measuredByteLength(result.summary_structured_json);
            return result;
          })
        );
        return hydratedRows.filter((row): row is VectorRow => row !== null);
      };

      try {
        {
          const embedded = await embedQueryTexts([input.query]);
          if (embedded.vectors[0]) {
            const queryVector = embedded.vectors[0];
            const embeddingTable = embeddingTableForDimensions(
              embedded.dimensions
            );
            let checkCoverage = mixedLocalRecall();
            if (!checkCoverage && visibility === "personal") {
              // An upgrade can remove the last import grant. Only opt into
              // coverage accounting here. The scoped candidate SQL below
              // still decides which sources this query may see and score.
              databaseReads++;
              const imported = await pool.query(
                `select 1 from memory_embeddings where owner_user_id=$1
                  and pds_embedding_receipt is not null and invalidated_at is null
                  and personal_deleted_at is null limit 1`,
                [actor.userId]
              );
              checkCoverage = imported.rows.length > 0;
            }
            let missingCoverage = false;
            const runStage = async (
              stage: RetrievalStageName,
              limit: number,
              parentNodeIds: string[] = [],
              signal?: AbortSignal
            ): Promise<StageResult> => {
              const started = Date.now();
              const read = signal ? cancellableRead(pool, signal) : pool;
              // Cost follows the requested operation, not stage over-fetching.
              const pools = planRepositorySearch({
                retrievalScope: "personal",
                searchDomain,
                repositoryContext,
                retrievalStage: scanOnly ? "score_scan" : stage,
                limit: requestedLimit,
                candidateLimit: limit,
                maxSearchPasses: input.maxSearchPasses
              });
              if (pools.current > 0) searchPasses = 2;
              // Admit summary generations, then retain their chunks as citations.
              const candidates = personalSearchCandidatesSql(
                searchDomain,
                stage,
                checkCoverage
              );
              const match = localEmbeddingMatchSql("me", 5, "recall", "v");
              const groupBySource =
                searchDomain === "global" ||
                candidates.summaryStage ||
                checkCoverage;
              const useRawFallbackPlan =
                stage === "raw_fallback_search" &&
                (searchDomain === "project" ||
                  (searchDomain === "global" && pools.current === 0));
              const queryCandidates = (optimizeRawFallback: boolean) => {
                databaseReads += 1;
                // The same Project membership check applies to every chunk of
                // every source in a Captured Session.
                // A current-repository pool uses provenance to admit candidates.
                // Otherwise resolve provenance only for the selected Global rows.
                const deferRepositoryContext =
                  optimizeRawFallback &&
                  !checkCoverage &&
                  searchDomain === "global";
                const selectedSessions = optimizeRawFallback
                  ? `selected_raw_sessions as materialized (
                    select scoped_session.id from sessions scoped_session
                    where ${personalSourceSelectionSql("scoped_session", "$14")}
                  ),`
                  : "";
                const selectedSourceSession = (
                  alias: "ev_session" | "msg_session"
                ) => {
                  if (!optimizeRawFallback)
                    return personalSourceSelectionSql(alias, "$14");
                  const selected = `${alias}.id in (select id from selected_raw_sessions)`;
                  // NULL IN an empty set is false. Global recall admits
                  // standalone sources even when there are no eligible sessions.
                  return searchDomain === "global"
                    ? `(${alias}.id is null or ${selected})`
                    : `coalesce(${selected}, false)`;
                };
                const eligibleEvents = deferRepositoryContext
                  ? `eligible_raw_events as materialized (
                      select ev.id from memory_events ev
                      where ev.owner_user_id = $1 and ev.visibility = 'personal'
                        and ev.invalidated_at is null and ev.personal_deleted_at is null
                        and ev.include_in_embedding = true
                        and (${semanticMemoryEventEligibleSql("ev")})
                    ),`
                  : "";
                const eligibleEvent = deferRepositoryContext
                  ? "ev.id in (select id from eligible_raw_events)"
                  : semanticMemoryEventEligibleSql("ev");
                // Each embedding references exactly one source. Separate the
                // lookups so the event arm can use its source-link index.
                const sourceLinksJoin = optimizeRawFallback
                  ? `left join lateral (
                    select memory_node_id, (count(*) over ())::integer as source_link_count
                    from (
                      select link.memory_node_id from memory_node_sources link
                      where me.memory_event_id is not null and link.memory_event_id = me.memory_event_id
                      union all
                      select link.memory_node_id from memory_node_sources link
                      where me.message_id is not null and link.message_id = me.message_id
                    ) links
                    offset 0
                  ) mns on true`
                  : "left join memory_node_sources mns on mns.memory_event_id = me.memory_event_id or mns.message_id = me.message_id";
                return read.query<VectorRow & { missing_coverage?: boolean }>(
                  `
              with ${selectedSessions}${eligibleEvents}${candidates.ctes} ${checkCoverage ? "authorised" : "candidates"} as (
                select
                  coalesce(cma.id, mns.memory_node_id, me.memory_node_id, me.memory_event_id, me.message_id) as id,
                  me.id::text as embedding_id,
                  case
                    when me.memory_node_id is not null then 'memory_node'
                    when me.memory_event_id is not null then 'memory_event'
                    when me.message_id is not null then 'message'
                    else 'curated_memory'
                  end as source_type,
                  coalesce(me.memory_node_id, me.memory_event_id, me.message_id, me.curated_memory_assertion_id) as source_id,
                  me.owner_user_id,
                  $8::text as retrieval_stage,
                  ${candidates.parentNodeIds} as parent_node_ids,
                  false as has_out_of_window_sources,
                  null::json as filtered_source_items,
                  me.visibility,
                  mn.summary_structured_json,
                  null::text[] as lexical_anchors,
                  case
                    when mn.summary_text = '${ENCRYPTED_MEMORY_NODE_TEXT}' then 'node'
                    when mn.summary_text is null and me.source_text = '${ENCRYPTED_EMBEDDING_SOURCE_TEXT}' then 'embedding'
                  end as encrypted_text_source,
                  case
                    when me.memory_node_id is not null
                    then coalesce(mn.summary_text, me.source_text, '')
                    else coalesce(me.source_text, ev.payload ->> 'content', msg.content, '')
                  end as summary_text,
                  coalesce(mn.summary_model, linked_mn.summary_model) as lcm_summary_model,
                  (
                    (mn.id is not null and mn.summary_model is null)
                    or
                    (linked_mn.id is not null and linked_mn.summary_model is null)
                  ) as lcm_summary_pending,
                  case
                    when me.memory_node_id is not null then mn.summary_embedding_revision
                    else null
                  end as source_generation,
                  ${checkCoverage ? `case when ${match} and ${matchingRecallSourceSql} then 1 - (v.embedding <=> $3::vector) end` : "1 - (v.embedding <=> $3::vector)"} as score,
                  coalesce(
                    case
                      when me.memory_node_id is not null then (
                        select max(
                          coalesce(
                            source_ev.source_event_time,
                            source_msg.source_event_time,
                            source_ev.captured_at,
                            source_msg.captured_at
                          )
                        )
                        from memory_node_sources source_mns
                        left join memory_events source_ev on source_ev.id = source_mns.memory_event_id and source_ev.invalidated_at is null
                        left join messages source_msg on source_msg.id = source_mns.message_id and source_msg.invalidated_at is null and source_msg.recall_eligible = true
                        where source_mns.memory_node_id = me.memory_node_id
                      )
                      else null
                    end,
                    coalesce(ev.source_event_time, ev.captured_at),
                    coalesce(msg.source_event_time, msg.captured_at),
                    cma.updated_at,
                    me.created_at
                  ) as occurred_at,
                  me.created_at as created_at,
                  me.embedding_model,
                  me.pds_embedding_receipt->>'artifactId' as peer_artifact,
                  me.embedding_dimensions,
                  me.source_chunk_index,
                  me.source_chunk_count,
                  jsonb_build_array(
                    me.visibility,
                    case when me.memory_node_id is not null then 'memory_node'
                      when me.memory_event_id is not null then 'memory_event'
                      when me.message_id is not null then 'message'
                      else 'curated_memory' end,
                    coalesce(me.memory_node_id, me.memory_event_id, me.message_id, me.curated_memory_assertion_id),
                    case when me.memory_node_id is not null then 0 else coalesce(me.source_chunk_index, 0) end,
                    case when me.memory_node_id is not null then 1 else coalesce(me.source_chunk_count, 1) end,
                    case when me.memory_node_id is not null then mn.summary_embedding_revision else null end
                  ) as candidate_key,
                  ${optimizeRawFallback ? "mns.source_link_count," : ""}
                  ${deferRepositoryContext ? "null::jsonb" : candidates.repositoryContexts} as repository_contexts
                from ${candidates.from}
                ${checkCoverage ? "left" : ""} join ${embeddingTable} v on v.memory_embedding_id = me.id
                left join memory_nodes mn on mn.id = me.memory_node_id and mn.invalidated_at is null and mn.personal_deleted_at is null
                left join memory_events ev on ev.id = me.memory_event_id and ev.invalidated_at is null and ev.include_in_embedding = true
                left join messages msg on msg.id = me.message_id and msg.invalidated_at is null and msg.recall_eligible = true
                left join curated_memory_assertions cma
                  on cma.id = me.curated_memory_assertion_id
                 and cma.status = 'current'
                 and cma.suppressed_at is null
                 and (cma.expires_at is null or cma.expires_at > now())
                ${checkCoverage ? "left join curated_memory_topics cmt on cmt.id=cma.topic_id" : ""}
                ${deferRepositoryContext ? "" : candidates.contextJoin}
                left join sessions ev_session on ev_session.id = ev.session_id
                left join sessions msg_session on msg_session.id = msg.session_id
                ${sourceLinksJoin}
                left join memory_nodes linked_mn on linked_mn.id = mns.memory_node_id and linked_mn.invalidated_at is null and linked_mn.personal_deleted_at is null
                where me.invalidated_at is null
                  and (me.memory_event_id is null or (ev.owner_user_id=$1 and ev.visibility='personal' and ev.personal_deleted_at is null and ${selectedSourceSession("ev_session")}))
                  and (me.message_id is null or (msg.owner_user_id=$1 and msg.visibility='personal' and ${selectedSourceSession("msg_session")}))
                  and not (
                    me.memory_event_id is not null
                    and not (${eligibleEvent})
                  )
                  and not (
                    me.message_id is not null
                    and exists (
                      select 1 from conversation_items approval_item
                      where approval_item.owner_user_id=msg.owner_user_id
                        and msg.idempotency_key='message:' || coalesce(approval_item.metadata ->> 'canonicalConversationItemKey',approval_item.canonical_item_key,approval_item.logical_source_id,approval_item.id::text)
                        and ${approvalConversationItemSql("approval_item")}
                    )
                  )
                  and ${checkCoverage ? "me.personal_deleted_at is null" : match}
                  and (
                    (
                      me.memory_node_id is not null
                      and mn.id is not null
                      and me.personal_deleted_at is null
                      and me.source_hash = encode(digest(
                        coalesce(mn.source_hash, mn.id::text)
                          || ':lcm-summary-embedding-anchors-v1:'
                          || mn.summary_embedding_revision::text,
                        'sha256'
                      ), 'hex')
                    )
                    or (
                      me.memory_event_id is not null
                      and ev.id is not null
                      and me.personal_deleted_at is null
                    )
                    or (me.message_id is not null and msg.id is not null)
                    or (
                      me.curated_memory_assertion_id is not null
                      and cma.id is not null
                      and ${activeCuratedMemoryEvidencePredicate("cma")}
                    )
                  )
                  and me.visibility = 'personal'
                  and (me.memory_event_id is null or sync_session_recall_ready(ev.session_id))
                  and (me.message_id is null or sync_session_recall_ready(msg.session_id))
                  and me.owner_user_id = $1
                  and ($2::visibility_scope is null or me.visibility = $2::visibility_scope)
                  and (me.curated_memory_assertion_id is null or ${personalCuratedMemorySelectionSql("cma", "$14", "$9", "$10")})
                  and (me.memory_event_id is null or (($9::timestamptz is null or coalesce(ev.source_event_time, ev.captured_at) >= $9) and ($10::timestamptz is null or coalesce(ev.source_event_time, ev.captured_at) < $10)))
                  and (me.message_id is null or (($9::timestamptz is null or coalesce(msg.source_event_time, msg.captured_at) >= $9) and ($10::timestamptz is null or coalesce(msg.source_event_time, msg.captured_at) < $10)))
                  and (
                    ($8::text in ('rollup_search', 'leaf_search', 'scoped_leaf_search') and mn.id is not null)
                    or (
                      $8::text = 'fresh_pending_search'
                      and me.memory_node_id is null
                      and coalesce(ev.payload ->> 'actor', msg.role, '') <> 'tool'
                      and (
                        (
                          me.memory_event_id is not null
                          and not exists (
                            select 1
                            from memory_node_sources linked_source
                            join memory_nodes linked_node on linked_node.id = linked_source.memory_node_id
                            where linked_source.memory_event_id = me.memory_event_id
                              and linked_node.invalidated_at is null and linked_node.personal_deleted_at is null
                              and linked_node.kind = 'leaf'
                          )
                        )
                        or (
                          me.message_id is not null
                          and not exists (
                            select 1
                            from memory_node_sources linked_source
                            join memory_nodes linked_node on linked_node.id = linked_source.memory_node_id
                            where linked_source.message_id = me.message_id
                              and linked_node.invalidated_at is null and linked_node.personal_deleted_at is null
                              and linked_node.kind = 'leaf'
                          )
                        )
                      )
                    )
                    or (
                      $8::text = 'raw_fallback_search'
                      and me.memory_node_id is null
                      and coalesce(ev.payload ->> 'actor', msg.role, '') <> 'tool'
                    )
                    or (
                      $8::text = 'curated_memory_search'
                      and me.curated_memory_assertion_id is not null
                      and cma.id is not null
                    )
                  )
              )
              ${deferRepositoryContext ? ", selected_global_candidates as materialized (" : ""}
              ${
                checkCoverage
                  ? `, producer_coverage as (
                select source_type, source_id, source_generation, embedding_model, peer_artifact,
                  max(score) as strongest,
                  count(distinct source_chunk_index) filter (where score is not null) = max(source_chunk_count)
                    and min(source_chunk_count) = max(source_chunk_count)
                    and min(source_chunk_index) = 0 and max(source_chunk_index) = max(source_chunk_count)-1 as complete
                from authorised
                group by source_type, source_id, source_generation, embedding_model, peer_artifact
              ), direct_producer as (
                -- Split points may differ by engine. Choose one current
                -- representation before quotas, preserving each distinct
                -- excerpt and its citation within that representation.
                select distinct on (source_type,source_id) source_type,source_id,embedding_model,peer_artifact
                from producer_coverage
                where source_type<>'memory_node' and strongest is not null
                order by source_type,source_id,complete desc,strongest desc,(embedding_model=$5) desc,embedding_model,peer_artifact
              ), candidates as (
                select a.* from authorised a
                where a.score is not null and (a.source_type='memory_node' or exists (
                  select 1 from direct_producer d where d.source_type=a.source_type
                    and d.source_id=a.source_id and d.embedding_model=a.embedding_model
                    and d.peer_artifact is not distinct from a.peer_artifact
                ))
              ), coverage as (
                select exists(
                  select 1 from producer_coverage
                  group by source_type, source_id, source_generation
                  having not bool_or(complete)
                ) as missing_coverage
              )
              select * from coverage left join`
                  : "select * from"
              } (
                ${
                  groupBySource
                    ? `(select candidates.*, 'global'::text as candidate_pool from candidates
                  join (
                    select candidate_key from candidates group by candidate_key
                    order by max(score) desc, max(created_at) desc, min(source_id::text) limit $4
                  ) global_keys using (candidate_key))`
                    : `(select candidates.*, 'global'::text as candidate_pool from candidates
                  order by score desc, created_at desc, source_id limit $4)`
                }
                union all
                ${
                  candidates.summaryStage || checkCoverage
                    ? `(select candidates.*, 'current'::text as candidate_pool from candidates
                  join (
                    select candidate_key from candidates
                    where $13::integer>0 and jsonb_array_length(repository_contexts)>0
                      and not exists(select 1 from jsonb_array_elements(repository_contexts) context
                        where not coalesce(repository_scope_matches(context->'identity',$12::text),false))
                    group by candidate_key
                    order by max(score) desc, max(created_at) desc, min(source_id::text) limit $13
                  ) current_keys using (candidate_key))`
                    : `(select candidates.*, 'current'::text as candidate_pool from candidates
                  where $13::integer>0 and jsonb_array_length(repository_contexts)>0
                    and not exists(select 1 from jsonb_array_elements(repository_contexts) context
                      where not coalesce(repository_scope_matches(context->'identity',$12::text),false))
                  order by score desc, created_at desc, source_id limit $13)`
                }
              ) pooled ${checkCoverage ? "on true" : ""}
              ${
                deferRepositoryContext
                  ? `)
                     select pooled.*, resolved.contexts as selected_repository_contexts
                     from selected_global_candidates pooled
                     join lateral (
                       select repo_context.contexts from memory_embeddings me
                       left join memory_events ev on ev.id = me.memory_event_id
                       left join messages msg on msg.id = me.message_id
                       left join curated_memory_assertions cma on cma.id = me.curated_memory_assertion_id
                       ${candidates.contextJoin}
                       where me.id = pooled.embedding_id::uuid
                       offset 0
                     ) resolved on true`
                  : ""
              }
              order by score desc, created_at desc, source_id
            `,
                  [
                    actor.userId,
                    visibility,
                    vectorLiteral(queryVector),
                    // Over-fetch Global by the current pool so overlap can be backfilled.
                    pools.global + pools.current,
                    embedded.model,
                    embedded.dimensions,
                    localEmbeddingVersion(),
                    stage,
                    sourceAfter,
                    sourceBefore,
                    parentNodeIds,
                    currentRepositoryScope,
                    pools.current,
                    JSON.stringify(personalSourceSelection)
                  ]
                );
              };
              let vectorResult = await queryCandidates(useRawFallbackPlan);
              let candidateRetryDurationMs: number | undefined;
              // Multiple links for a raw source can tie on all ranking keys.
              // Use the original plan to preserve which link becomes the
              // primary citation when a selected source has that ambiguity.
              if (
                vectorResult.rows.some(
                  (row) => (row.source_link_count ?? 0) > 1
                )
              ) {
                const retryStarted = performance.now();
                vectorResult = await queryCandidates(false);
                candidateRetryDurationMs = Math.round(
                  performance.now() - retryStarted
                );
              }
              const uniqueRows = new Map<string, VectorRow>();
              for (const candidate of vectorResult.rows) {
                if (candidate.missing_coverage) missingCoverage = true;
                if (checkCoverage && !candidate.embedding_id) continue;
                const row = candidate.selected_repository_contexts
                  ? {
                      ...candidate,
                      repository_contexts:
                        candidate.selected_repository_contexts
                    }
                  : candidate;
                const key = canonicalGlobalCandidateKey(row);
                const previous = uniqueRows.get(key);
                const reference: MemorySearchResult["citation"] = {
                  nodeId: row.id,
                  sourceType: row.source_type,
                  sourceId: row.source_id,
                  sourceChunkIndex: row.source_chunk_index,
                  sourceChunkCount: row.source_chunk_count,
                  retrievalStage: row.retrieval_stage,
                  parentNodeIds: row.parent_node_ids ?? [],
                  sourceGeneration: row.source_generation ?? undefined,
                  occurredAt: row.occurred_at?.toISOString(),
                  visibility: row.visibility,
                  provenance: {
                    candidatePool: row.candidate_pool,
                    project: classifyRepositoryEvidence(
                      row.repository_contexts,
                      repositoryContext
                    )
                  }
                };
                if (previous && groupBySource) {
                  previous.observed_references = [
                    ...(previous.observed_references ?? []),
                    reference
                  ];
                  previous.parent_node_ids = [
                    ...new Set([
                      ...(previous.parent_node_ids ?? []),
                      ...(row.parent_node_ids ?? [])
                    ])
                  ];
                } else
                  uniqueRows.set(
                    groupBySource
                      ? key
                      : JSON.stringify([key, row.id, uniqueRows.size]),
                    { ...row, observed_references: [reference] }
                  );
              }
              // Keep every current-Project candidate, then fill the remaining
              // slots from Global in score order.
              const fromCurrent = (row: VectorRow) =>
                (row.observed_references ?? []).some(
                  (reference) =>
                    reference.provenance?.candidatePool === "current"
                );
              let globalSlots =
                pools.global +
                pools.current -
                [...uniqueRows.values()].filter(fromCurrent).length;
              const selectedRows = [...uniqueRows.values()].filter(
                (row) => fromCurrent(row) || globalSlots-- > 0
              );
              const currentSelected = selectedRows.filter(fromCurrent).length;
              currentRepositoryCandidateCount += currentSelected;
              globalCandidateCount += selectedRows.length - currentSelected;
              const rows = await hydrateSearchRows(
                selectedRows.map((row) => {
                  const filteredSummary = row.has_out_of_window_sources
                    ? filteredNodeSourceText(row.filtered_source_items)
                    : null;
                  return filteredSummary
                    ? {
                        ...row,
                        summary_text: filteredSummary,
                        summary_representation: "filtered_sources" as const
                      }
                    : row;
                }),
                read
              );
              signal?.throwIfAborted();
              return {
                name: stage,
                rows,
                durationMs: Date.now() - started,
                candidateRetryDurationMs,
                parentNodeIds
              };
            };

            const skippedRawFallback: StageResult = {
              name: "raw_fallback_search",
              rows: [],
              durationMs: 0,
              parentNodeIds: []
            };
            const emptyStage = (
              name: RetrievalStageName,
              parentNodeIds: string[] = []
            ): StageResult => ({
              name,
              rows: [],
              durationMs: 0,
              parentNodeIds
            });
            const runScopedLeaves = async (
              parentNodeIds: string[]
            ): Promise<StageResult> =>
              parentNodeIds.length > 0
                ? runStage(
                    "scoped_leaf_search",
                    scopedLeafCandidateLimit,
                    parentNodeIds
                  )
                : emptyStage("scoped_leaf_search", parentNodeIds);
            const runRequestedSemanticStage = async (): Promise<
              StageResult[]
            > => {
              if (!requestedStage) {
                return [];
              }
              if (requestedStage === "rollup_search") {
                return [await runStage("rollup_search", rollupCandidateLimit)];
              }
              if (requestedStage === "leaf_search") {
                return [await runStage("leaf_search", leafCandidateLimit)];
              }
              if (requestedStage === "curated_memory_search") {
                return [
                  await runStage(
                    "curated_memory_search",
                    curatedMemoryCandidateLimit
                  )
                ];
              }
              if (requestedStage === "fresh_pending_search") {
                return [
                  await runStage("fresh_pending_search", freshCandidateLimit)
                ];
              }
              if (requestedStage === "raw_fallback_search") {
                return [
                  rawFallbackEnabled
                    ? await runStage("raw_fallback_search", rawCandidateLimit)
                    : skippedRawFallback
                ];
              }
              return [
                await runScopedLeaves(
                  requestedParentNodeIds.length > 0 ? visibleParentNodeIds : []
                )
              ];
            };
            const runDefaultSemanticStages = async (): Promise<
              StageResult[]
            > => {
              const rollups = runStage("rollup_search", rollupCandidateLimit);
              const primary = Promise.all([
                rollups,
                runStage("leaf_search", leafCandidateLimit),
                runStage("curated_memory_search", curatedMemoryCandidateLimit),
                runStage("fresh_pending_search", freshCandidateLimit)
              ] as const);
              const scopedLeaves = rollups.then((result) =>
                runScopedLeaves(
                  requestedParentNodeIds.length > 0
                    ? visibleParentNodeIds
                    : result.rows
                        .slice(0, rollupResultLimit)
                        .map((row) => row.source_id)
                )
              );
              // Fresh search excludes events represented by active leaves.
              // Raw fallback must finish checking their embedding coverage.
              if (scanOnly || checkCoverage || !rawFallbackEnabled) {
                const [stages, scoped, raw] = await Promise.all([
                  primary,
                  scopedLeaves,
                  rawFallbackEnabled
                    ? runStage("raw_fallback_search", rawCandidateLimit)
                    : skippedRawFallback
                ]);
                return [...stages, raw, scoped];
              }

              const controller = new AbortController();
              const rawStarted = Date.now();
              let rawFinished = false;
              const raw = runStage(
                "raw_fallback_search",
                rawCandidateLimit,
                [],
                controller.signal
              )
                .then(
                  (result) => ({ result }),
                  (error: unknown) => ({ error })
                )
                .finally(() => {
                  rawFinished = true;
                });
              try {
                const [stages, scoped] = await Promise.all([
                  primary,
                  scopedLeaves
                ]);
                if (!rawFinished) {
                  const available = [...stages, scoped];
                  const rows = primaryEvidenceRows((name) => {
                    const stage = available.find(
                      (entry) => entry.name === name
                    );
                    return stage ? aboveThreshold(stage) : [];
                  });
                  const distinct = new Set(
                    rows.map((row) =>
                      searchResultKey(row, searchResultText(row))
                    )
                  );
                  if (distinct.size >= requestedLimit) {
                    // The raw promise handles late failures. Each read owns its
                    // connection until cancellation and rollback finish.
                    return [
                      ...stages,
                      {
                        ...skippedRawFallback,
                        durationMs: Date.now() - rawStarted,
                        cancelled: true
                      },
                      scoped
                    ];
                  }
                }
                const outcome = await raw;
                if ("error" in outcome) throw outcome.error;
                return [...stages, outcome.result, scoped];
              } finally {
                if (!rawFinished) controller.abort();
              }
            };
            const stages = requestedStage
              ? await runRequestedSemanticStage()
              : await runDefaultSemanticStages();
            if (stages.length > 0) {
              vectorRows.push(...stages.flatMap(aboveThreshold));
              embeddingMetadata = defaultRetrievalMetadata({
                retrievalMode: "semantic_vector",
                vectorHitsCount: vectorRows.length,
                vectorCandidateCount: vectorRows.length,
                embeddingModel: embedded.model,
                embeddingDimensions: embedded.dimensions,
                semanticRetrievalComplete: !missingCoverage,
                ...(missingCoverage
                  ? {
                      semanticRetrievalError:
                        "Some memories could not be searched with the selected embedding model."
                    }
                  : {}),
                databaseReads,
                hydrationCount,
                hydrationBytes,
                decryptCount,
                decryptBytes,
                embeddingCalls: 1,
                embeddingTokens: embedded.measuredTokens,
                temporalFilter
              });
              stageDiagnostics.push(
                ...stages.map((stage) => ({
                  name: stage.name,
                  ran: stage !== skippedRawFallback,
                  ...(stage.cancelled ? { cancelled: true } : {}),
                  used: false,
                  candidateCount: stage.rows.length,
                  selectedCount: 0,
                  durationMs: stage.durationMs,
                  ...(stage.candidateRetryDurationMs === undefined
                    ? {}
                    : {
                        candidateRetryDurationMs: stage.candidateRetryDurationMs
                      }),
                  parallelGroup:
                    stage.name === "scoped_leaf_search"
                      ? "post_rollup"
                      : "initial_candidates",
                  temporalFilterApplied: Boolean(temporalFilter),
                  parentNodeIds: stage.parentNodeIds,
                  topScore: stage.rows[0]?.score,
                  scoreThreshold: scoreThresholds[stage.name],
                  countAboveThreshold: stage.rows.filter(
                    (row) => Number(row.score) >= scoreThresholds[stage.name]
                  ).length,
                  maxAllowed: stageMaxAllowed[stage.name],
                  rejectedCount: stage.rows.filter(
                    (row) => Number(row.score) < scoreThresholds[stage.name]
                  ).length,
                  candidateIds: stage.rows
                    .filter(
                      (row) => Number(row.score) >= scoreThresholds[stage.name]
                    )
                    .slice(0, stageMaxAllowed[stage.name])
                    .map((row) => row.source_id)
                }))
              );
            }
          }
        }
      } catch (error) {
        const semanticRetrievalError =
          error instanceof Error ? error.message : String(error);
        console.warn(
          `Local embedding query failed; semantic retrieval unavailable: ${
            semanticRetrievalError
          }`
        );
        embeddingMetadata = defaultRetrievalMetadata({
          semanticRetrievalComplete: false,
          semanticRetrievalError,
          databaseReads,
          hydrationCount,
          hydrationBytes,
          decryptCount,
          decryptBytes,
          embeddingCalls: 1,
          embeddingTokens: null,
          temporalFilter
        });
        stageDiagnostics.push({
          name: requestedStage ?? "semantic_retrieval",
          ran: true,
          used: false,
          candidateCount: 0,
          selectedCount: 0,
          durationMs: 0,
          error: semanticRetrievalError
        });
      }
      const rowsByStage = (stage: RetrievalStageName): VectorRow[] =>
        vectorRows.filter((row) => row.retrieval_stage === stage);
      const renderResults = async (
        stage: RetrievalStageName | null,
        resultLimit: number
      ): Promise<MemorySearchResult[]> => {
        const merged = new Map<
          string,
          MemorySearchResult & {
            createdAt: Date;
            stagePriority: number;
            baseScore: number;
            repositoryContexts: unknown[];
            selectedEmbeddingId: string | null;
          }
        >();
        const addRow = (row: VectorRow, weight: number) => {
          const summaryText = searchResultText(row);
          const exactAnchorMatches = (input.exactHints ?? []).filter((hint) =>
            [summaryText, ...(row.lexical_anchors ?? [])].some((text) =>
              text.includes(hint)
            )
          );
          const key = searchResultKey(row, summaryText);
          const baseScore =
            Number(row.score) * weight +
            Math.min(exactAnchorMatches.length, 4) * 0.25;
          const priority = stagePriority[row.retrieval_stage];
          const existing = merged.get(key);
          const repositoryContexts = [
            ...(existing?.repositoryContexts ?? []),
            ...(row.repository_contexts ?? [])
          ];
          const affinity = classifyRepositoryEvidence(
            repositoryContexts,
            repositoryContext
          );
          const provenance =
            searchDomain === "global"
              ? {
                  project: {
                    classification: affinity.classification,
                    label: affinity.label,
                    branch: affinity.branch
                  },
                  repositoryPreference: {
                    repository: affinity.repositoryBonus,
                    branch: affinity.branchBonus
                  },
                  sourceAssignments: repositoryContexts.flatMap((context) => {
                    const row =
                      context && typeof context === "object"
                        ? (context as Record<string, unknown>)
                        : {};
                    if (typeof row.sessionId !== "string") return [];
                    return [
                      {
                        sessionId: row.sessionId,
                        assignmentSource:
                          row.assignmentSource === "manual_override"
                            ? "manual_override"
                            : "automatic",
                        capturedProjectLabel:
                          typeof row.capturedProjectLabel === "string"
                            ? row.capturedProjectLabel
                            : null,
                        effectiveProjectLabel: classifyRepositoryEvidence(
                          [context],
                          repositoryContext
                        ).label
                      }
                    ];
                  }),
                  projectSources: [
                    ...new Map(
                      repositoryContexts.map((context) => {
                        const source = classifyRepositoryEvidence(
                          [context],
                          repositoryContext
                        );
                        return [
                          JSON.stringify(source),
                          {
                            classification: source.classification,
                            label: source.label,
                            branch: source.branch
                          }
                        ];
                      })
                    ).values()
                  ],
                  lineageSessionIds: [
                    ...new Set(
                      repositoryContexts.flatMap((context) =>
                        typeof (context as { sessionId?: unknown })
                          ?.sessionId === "string"
                          ? [(context as { sessionId: string }).sessionId]
                          : []
                      )
                    )
                  ]
                }
              : undefined;
          const observedReferences =
            searchDomain === "global" || row.source_type === "memory_node"
              ? [
                  ...new Map(
                    [
                      ...(existing?.observedReferences ?? []),
                      ...(row.observed_references ?? [])
                    ].map((reference) => [JSON.stringify(reference), reference])
                  ).values()
                ]
              : undefined;
          const score =
            baseScore + affinity.repositoryBonus + affinity.branchBonus;
          if (
            !existing ||
            baseScore > existing.baseScore ||
            (baseScore === existing.baseScore &&
              priority > existing.stagePriority)
          ) {
            merged.set(key, {
              selectedEmbeddingId: row.embedding_id,
              nodeId: row.id,
              sourceType: row.source_type,
              sourceId: row.source_id,
              sourceChunkIndex: row.source_chunk_index ?? undefined,
              sourceChunkCount: row.source_chunk_count ?? undefined,
              retrievalStage: row.retrieval_stage,
              parentNodeIds: [
                ...new Set([
                  ...(existing?.parentNodeIds ?? []),
                  ...(row.parent_node_ids ?? [])
                ])
              ],
              sourceGeneration: row.source_generation ?? undefined,
              occurredAt: row.occurred_at?.toISOString(),
              visibility: row.visibility,
              summaryText,
              summaryRepresentation: row.summary_representation,
              lexicalAnchors: row.lexical_anchors ?? undefined,
              exactAnchorMatches:
                exactAnchorMatches.length > 0 ? exactAnchorMatches : undefined,
              lcmNodeSummaryStatus: row.lcm_summary_pending
                ? "pending"
                : row.lcm_summary_model
                  ? "summarized"
                  : undefined,
              lcmNodeSummaryModel: row.lcm_summary_model ?? undefined,
              score,
              baseScore,
              repositoryContexts,
              observedReferences,
              provenance,
              citation: {
                nodeId: row.id,
                sourceType: row.source_type,
                sourceId: row.source_id,
                sourceChunkIndex: row.source_chunk_index ?? undefined,
                sourceChunkCount: row.source_chunk_count ?? undefined,
                retrievalStage: row.retrieval_stage,
                parentNodeIds: [
                  ...new Set([
                    ...(existing?.parentNodeIds ?? []),
                    ...(row.parent_node_ids ?? [])
                  ])
                ],
                sourceGeneration: row.source_generation ?? undefined,
                occurredAt: row.occurred_at?.toISOString(),
                visibility: row.visibility,
                provenance
              },
              createdAt: row.occurred_at ?? row.created_at,
              stagePriority: priority
            });
          } else if (
            existing &&
            (searchDomain === "global" || row.source_type === "memory_node")
          ) {
            existing.repositoryContexts = repositoryContexts;
            existing.score =
              existing.baseScore +
              affinity.repositoryBonus +
              affinity.branchBonus;
            existing.provenance = provenance;
            existing.citation.provenance = provenance;
            existing.observedReferences = observedReferences;
            existing.parentNodeIds = [
              ...new Set([
                ...(existing.parentNodeIds ?? []),
                ...(row.parent_node_ids ?? [])
              ])
            ];
            existing.citation.parentNodeIds = existing.parentNodeIds;
          }
        };

        if (stage) {
          for (const row of rowsByStage(stage)) {
            addRow(row, stageWeight[stage]);
          }
        } else {
          for (const row of primaryEvidenceRows(rowsByStage)) {
            addRow(row, stageWeight[row.retrieval_stage]);
          }
          if (merged.size < resultLimit) {
            for (const row of rowsByStage("raw_fallback_search")) {
              addRow(row, stageWeight.raw_fallback_search);
            }
          }
        }

        const selectedEmbeddingIds = new Map(
          [...merged.values()].map((result) => [
            retrievalContextKey(result),
            result.selectedEmbeddingId
          ])
        );
        let results: MemorySearchResult[] = [...merged.values()]
          .sort(
            (left, right) =>
              right.score - left.score ||
              right.stagePriority - left.stagePriority ||
              right.createdAt.getTime() - left.createdAt.getTime() ||
              (left.sourceId ?? left.nodeId).localeCompare(
                right.sourceId ?? right.nodeId
              )
          )
          .slice(0, resultLimit)
          .map((result) => ({
            nodeId: result.nodeId,
            sourceType: result.sourceType,
            sourceId: result.sourceId,
            sourceChunkIndex: result.sourceChunkIndex,
            sourceChunkCount: result.sourceChunkCount,
            retrievalStage: result.retrievalStage,
            parentNodeIds: result.parentNodeIds,
            sourceGeneration: result.sourceGeneration,
            occurredAt: result.occurredAt,
            visibility: result.visibility,
            summaryText: result.summaryText,
            summaryRepresentation: result.summaryRepresentation,
            lexicalAnchors: result.lexicalAnchors,
            exactAnchorMatches: result.exactAnchorMatches,
            lcmNodeSummaryStatus: result.lcmNodeSummaryStatus,
            lcmNodeSummaryModel: result.lcmNodeSummaryModel,
            score: result.score,
            citation: result.citation,
            provenance: result.provenance,
            observedReferences: result.observedReferences
          }));

        if (input.includeEventContext && results.length > 0) {
          const context = await retrieveCanonicalEventContext(
            pool,
            {
              userId: actor.userId,
              hits: results
                .filter((result) => result.sourceType === "memory_event")
                .map((result) => ({
                  ...result,
                  embeddingId: selectedEmbeddingIds.get(
                    retrievalContextKey(result)
                  )
                })),
              selection: personalSourceSelection,
              searchDomain,
              sessionId: input.sessionId,
              projectId: input.projectId,
              sourceAfter,
              sourceBefore
            },
            async (event) => {
              if (
                event.payload.content !== ENCRYPTED_MEMORY_EVENT_TEXT &&
                event.payload.contentEncrypted !== true
              ) {
                return event;
              }
              if (!hasMemoryEventEncryptionProvider) {
                throw new Error(
                  "Encryption provider is required to retrieve canonical Memory Events"
                );
              }
              const payload = await decryptAuthorizedMemoryEventPayload(
                pool,
                await resolveMemoryEventEncryptionProvider(event.id),
                { ownerUserId: event.owner_user_id, memoryEventId: event.id }
              );
              if (!payload || payload.content === ENCRYPTED_MEMORY_EVENT_TEXT) {
                throw new Error("Encrypted canonical Memory Event is missing");
              }
              return {
                ...event,
                payload: { ...payload, contentEncrypted: false }
              };
            }
          );
          results = results.flatMap((result) => {
            if (result.sourceType !== "memory_event") {
              return [result];
            }
            const sourceItems = context.get(retrievalContextKey(result)) ?? [];
            const matched = sourceItems.filter(
              (item) => item.provenance?.contextRole === "matched"
            );
            // A stale or inaccessible source must not survive as an embedding fragment.
            if (matched.length === 0) {
              return [];
            }
            return [
              {
                ...result,
                summaryText: matched[0]!.text ?? "",
                sourceItems
              }
            ];
          });
        }

        return results;
      };

      const requestedStageDiagnostics = requestedStage
        ? stageDiagnostics.find((stage) => stage.name === requestedStage)
        : undefined;
      if (requestedStage && input.strictLimit) {
        const maxAllowed =
          requestedStageDiagnostics?.maxAllowed ??
          stageMaxAllowed[requestedStage];
        const countAboveThreshold =
          requestedStageDiagnostics?.countAboveThreshold ??
          rowsByStage(requestedStage).length;
        if (requestedLimit > maxAllowed) {
          throw Object.assign(
            new Error(
              `Requested ${requestedLimit} ${requestedStage} candidates but the configured stage maximum is ${maxAllowed}`
            ),
            {
              statusCode: 400,
              payload: {
                error: "limit_exceeds_stage_max",
                stage: requestedStage,
                requested: requestedLimit,
                maxAllowed
              }
            }
          );
        }
        if (requestedLimit > countAboveThreshold) {
          throw Object.assign(
            new Error(
              `Requested ${requestedLimit} ${requestedStage} candidates but only ${countAboveThreshold} are above threshold`
            ),
            {
              statusCode: 400,
              payload: {
                error: "limit_exceeds_available_candidates",
                stage: requestedStage,
                requested: requestedLimit,
                countAboveThreshold,
                maxAllowed
              }
            }
          );
        }
      }
      if (scanOnly) {
        // With the default candidate floors, an explicit stage with a result
        // limit of ten or less reads the same candidate pool as this scan.
        const projectStageBudget = Math.min(input.projectStageBudget ?? 0, 6);
        const projectStages =
          searchDomain === "project" &&
          requestedLimit <= 10 &&
          !requestedParentNodeIds.length &&
          input.recentDays === undefined &&
          embeddingMetadata.semanticRetrievalComplete &&
          projectStageBudget > 0
            ? Object.fromEntries(
                (
                  await Promise.allSettled(
                    stageDiagnostics
                      .filter((detail) => (detail.countAboveThreshold ?? 0) > 0)
                      .slice(0, projectStageBudget)
                      .flatMap((detail) => {
                        const stage = vectorRows.find(
                          (row) => row.retrieval_stage === detail.name
                        )?.retrieval_stage;
                        // The explicit scoped leaf search rechecks its parent
                        // nodes and builds a pool from those authorized IDs.
                        if (!stage || stage === "scoped_leaf_search") return [];
                        const limit = Math.min(
                          requestedLimit,
                          stageMaxAllowed[stage],
                          detail.countAboveThreshold ?? 0
                        );
                        return [
                          renderResults(stage, limit).then(
                            (hits) =>
                              [
                                stage,
                                {
                                  limit,
                                  hits,
                                  retrieval: defaultRetrievalMetadata({
                                    retrievalMode: "semantic_vector",
                                    semanticRetrievalComplete: true,
                                    embeddingModel:
                                      embeddingMetadata.embeddingModel,
                                    embeddingDimensions:
                                      embeddingMetadata.embeddingDimensions,
                                    embeddingCalls: 0,
                                    searchPasses: 1,
                                    vectorHitsCount: rowsByStage(stage).length,
                                    vectorCandidateCount:
                                      rowsByStage(stage).length,
                                    temporalFilter,
                                    stages: [
                                      {
                                        ...detail,
                                        durationMs: 0,
                                        candidateRetryDurationMs: undefined,
                                        used: hits.length > 0,
                                        selectedCount: hits.length
                                      }
                                    ]
                                  })
                                }
                              ] as const
                          )
                        ];
                      })
                  )
                ).flatMap((result) =>
                  result.status === "fulfilled" ? [result.value] : []
                )
              )
            : undefined;
        return {
          results: [],
          ...(projectStages ? { projectStages } : {}),
          metadata: {
            ...embeddingMetadata,
            searchPasses,
            globalCandidateCount,
            currentRepositoryCandidateCount,
            vectorHitsCount: 0,
            textHitsCount: 0,
            vectorCandidateCount: vectorRows.length,
            stages: stageDiagnostics.map((stage) => ({
              ...stage,
              used: false,
              selectedCount: 0
            }))
          }
        };
      }
      const results = await renderResults(requestedStage, requestedLimit);
      for (const stage of stageDiagnostics) {
        const count = results.filter(
          (result) => result.retrievalStage === stage.name
        ).length;
        stage.selectedCount = count;
        stage.used = count > 0;
      }
      embeddingMetadata = {
        ...embeddingMetadata,
        searchPasses,
        globalCandidateCount,
        currentRepositoryCandidateCount,
        vectorHitsCount: vectorRows.length,
        vectorCandidateCount: vectorRows.length,
        stages: stageDiagnostics
      };

      return { results, metadata: embeddingMetadata };
    },

    async createLcmNodes(actor, input) {
      const ownerUserId = actor.userId;
      const workClass = input.workClass ?? "normal_embedding_lcm";
      const suppressPlaintextPayload =
        managedCloudPlaintextMemoryPayloadsDisabled();
      if (suppressPlaintextPayload && !options.envelopeEncryptionProvider) {
        throw new Error(
          "Envelope encryption provider is required when plaintext Memory Node storage is disabled"
        );
      }
      const client = await pool.connect();

      try {
        await client.query("begin");
        const eventRows = await client.query<{
          id: string;
          visibility: Visibility;
          actor: MemoryActor | null;
          owner_user_id: string | null;
          session_id: string | null;
          turn_id: string | null;
          payload: MemoryEventPayload;
          captured_at: Date;
          source_event_time: Date | null;
        }>(
          `
          select
            me.id,
            me.visibility,
            me.payload ->> 'actor' as actor,
            me.owner_user_id,
            me.session_id,
            me.turn_id,
            me.payload,
            me.captured_at,
            me.source_event_time
          from memory_events me
          left join conversation_projection_processing_outbox processing
            on processing.event_id = me.id
          where me.invalidated_at is null
            and pds_session_recall_ready(me.session_id)
            and me.personal_deleted_at is null
            and me.visibility = $1
            and me.owner_user_id = $2
            and coalesce(processing.work_class, 'normal_embedding_lcm') = $3
            and ($5::uuid is null or me.session_id = $5::uuid)
            and me.include_in_lcm = true
            and ${semanticMemoryEventEligibleSql("me")}
            and (
              not exists (
                select 1
                from pds_logical_replicas pds_replica
                where pds_replica.local_session_id = me.session_id
              )
              or exists (
                select 1
                from conversation_source_artifacts source_authority
                where source_authority.session_id = me.session_id
                  and source_authority.owner_user_id = me.owner_user_id
                  and source_authority.replica_role = 'origin_local'
                  and source_authority.lifecycle = 'active'
              )
            )
            and not exists (
              select 1
              from memory_replicas target_replica
              join local_captured_session_logical_memories target_source
                on target_source.logical_memory_id=target_replica.logical_memory_id
              where target_source.local_session_id = me.session_id
                and target_replica.replica_role = 'target'
            )
            and not exists (
              select 1
              from memory_node_sources mns
              join memory_nodes mn on mn.id = mns.memory_node_id
              where mns.memory_event_id = me.id
                and mn.kind = 'leaf'
                and mn.invalidated_at is null and mn.personal_deleted_at is null
            )
          order by me.captured_at asc, me.id asc
          limit $4
        `,
          [
            input.visibility,
            ownerUserId,
            workClass,
            lcmCompactionMaxEvents(),
            input.sessionId ?? null
          ]
        );

        const hydratedEventRows = await Promise.all(
          eventRows.rows.map(async (event) => {
            if (
              (event.payload.content &&
                event.payload.content !== ENCRYPTED_MEMORY_EVENT_TEXT) ||
              !hasMemoryEventEncryptionProvider ||
              event.payload.contentEncrypted !== true
            ) {
              return event;
            }
            const payload = await decryptAuthorizedMemoryEventPayload(
              pool,
              await resolveMemoryEventEncryptionProvider(event.id),
              {
                ownerUserId: event.owner_user_id,
                memoryEventId: event.id
              }
            );
            return payload
              ? {
                  ...event,
                  actor: event.actor ?? payload.actor ?? null,
                  payload
                }
              : event;
          })
        );
        const freshTail = lcmFreshEventTail();
        const events =
          input.finalize || input.force
            ? hydratedEventRows
            : freshTail > 0 && hydratedEventRows.length > freshTail
              ? hydratedEventRows.slice(0, hydratedEventRows.length - freshTail)
              : freshTail === 0
                ? hydratedEventRows
                : [];
        const eventThreshold = lcmLeafEventThreshold();
        const tokenThreshold = lcmLeafTokenThreshold();
        const tokenModel = lcmSummaryModel();
        const historicalEncoding =
          workClass === "historical_import_backfill" && historicalCounts.size
            ? resolveTokenEncodingForModel(tokenModel).encoding
            : undefined;
        const leafNodeIds: string[] = [];

        const spans: { span: typeof events; tokenEstimate: number }[] = [];
        for (const sessionEvents of groupByLcmSessionKey(events)) {
          let currentSpan: typeof events = [];
          let currentTokens = 0;
          for (const event of sessionEvents) {
            const text = memoryEventLcmContent(event.payload) ?? "";
            const cached = historicalEncoding
              ? historicalCounts.get(
                  historicalCountKey(ownerUserId, historicalEncoding, text)
                )
              : undefined;
            const eventTokens =
              cached ?? estimateTokens(text, { model: tokenModel });
            if (
              currentSpan.length > 0 &&
              currentTokens + eventTokens > tokenThreshold
            ) {
              spans.push({ span: currentSpan, tokenEstimate: currentTokens });
              currentSpan = [];
              currentTokens = 0;
            }
            currentSpan.push(event);
            currentTokens += eventTokens;
            if (
              currentSpan.length >= eventThreshold ||
              currentTokens >= tokenThreshold
            ) {
              spans.push({ span: currentSpan, tokenEstimate: currentTokens });
              currentSpan = [];
              currentTokens = 0;
            }
          }
          if (currentSpan.length > 0 && (input.finalize || input.force)) {
            spans.push({ span: currentSpan, tokenEstimate: currentTokens });
          }
        }

        for (const { span, tokenEstimate } of spans) {
          if (span.length === 0) {
            continue;
          }
          const sourceItems: LcmSourceItem[] = span.map((event, position) => ({
            kind: "memory_event",
            sourceTable: "memory_events",
            sourceId: event.id,
            visibility: event.visibility,
            actor: event.actor ?? event.payload.actor,
            turnId: event.turn_id,
            createdAt: event.captured_at.toISOString(),
            occurredAt: (
              event.source_event_time ?? event.captured_at
            ).toISOString(),
            capturedAt: event.captured_at.toISOString(),
            text: memoryEventLcmContent(event.payload) ?? "",
            payload: lcmSourcePayloadForEvent(event),
            position
          }));
          const summaryText = leafSummaryText(sourceItems);
          const sourceItemsForStorage = suppressPlaintextPayload
            ? encryptedMemoryNodeJsonMarker()
            : sourceItems;
          const summaryTextForStorage = suppressPlaintextPayload
            ? ENCRYPTED_MEMORY_NODE_TEXT
            : summaryText;
          const node = await client.query<{ id: string }>(
            `
            insert into memory_nodes (
              owner_user_id,
              session_id,
              created_by_user_id,
              visibility,
              kind,
              depth,
              summary_text,
              body_text,
              capture_method,
              lcm_algorithm_version,
              source_items_json,
              source_event_count,
              source_token_estimate,
              summary_token_estimate,
              source_span_start,
              source_span_end,
              source_hash,
              work_class
            )
            values ($1, $2, $3, $4, 'leaf', 0, $5, $5, 'mcp', 'depth0-source-items-context-v2', $6::jsonb, $7, $8, $9, $10, $11, $12, $13)
            on conflict (source_hash) where source_hash is not null
            do update set
              owner_user_id = excluded.owner_user_id,
              session_id = excluded.session_id,
              created_by_user_id = excluded.created_by_user_id,
              visibility = excluded.visibility,
              summary_text = excluded.summary_text,
              body_text = excluded.body_text,
              source_items_json = excluded.source_items_json,
              lcm_algorithm_version = excluded.lcm_algorithm_version,
              summary_model = null,
              summary_prompt_version = null,
              summary_structured_json = null,
              summary_structured_schema_version = null,
              source_event_count = excluded.source_event_count,
              source_token_estimate = excluded.source_token_estimate,
              summary_token_estimate = excluded.summary_token_estimate,
              source_span_start = excluded.source_span_start,
              source_span_end = excluded.source_span_end,
              work_class = excluded.work_class,
              invalidated_at = null,
              invalidation_reason = null,
              updated_at = now()
            returning id
          `,
            [
              ownerUserId,
              span[0]!.session_id,
              actor.userId,
              input.visibility,
              summaryTextForStorage,
              JSON.stringify(sourceItemsForStorage),
              span.length,
              tokenEstimate,
              estimateTokens(summaryText, { model: tokenModel }),
              span[0]!.captured_at,
              span.at(-1)!.captured_at,
              sourceHash(
                "memory_event",
                span.map((event) => event.id).join(","),
                JSON.stringify(sourceItems)
              ),
              workClass
            ]
          );
          const nodeId =
            node.rows[0]?.id ??
            (
              await client.query<{ id: string }>(
                `
                select id
                from memory_nodes
                where source_hash = $1
                limit 1
              `,
                [
                  sourceHash(
                    "memory_event",
                    span.map((event) => event.id).join(","),
                    JSON.stringify(sourceItems)
                  )
                ]
              )
            ).rows[0]!.id;
          if (suppressPlaintextPayload && options.envelopeEncryptionProvider) {
            await client.query(
              `
              update memory_nodes
              set
                summary_text = $2,
                body_text = $2,
                source_items_json = $3::jsonb
              where id = $1
            `,
              [
                nodeId,
                ENCRYPTED_MEMORY_NODE_TEXT,
                JSON.stringify(encryptedMemoryNodeJsonMarker())
              ]
            );
            await persistEncryptedMemoryNodeFields(
              client,
              options.envelopeEncryptionProvider,
              {
                ownerUserId,
                visibility: input.visibility,
                nodeId,
                summaryText,
                bodyText: summaryText,
                sourceItems
              }
            );
          }
          leafNodeIds.push(nodeId);

          // Select the true neighbor before checking eligibility. A removed or
          // excluded neighbor must never be replaced by a later event.
          await client.query(
            `delete from memory_node_context_events where memory_node_id=$1`,
            [nodeId]
          );
          const boundary = span.at(-1)!;
          if (boundary.session_id !== null) {
            await client.query(
              `insert into memory_node_context_events (memory_node_id,memory_event_id)
               select $1,me.id
               from (
                 select next_event.* from memory_events next_event
                 cross join memory_events source_boundary
                 where next_event.session_id=$2
                   and source_boundary.id=$3
                   and (next_event.captured_at,next_event.id)>(source_boundary.captured_at,source_boundary.id)
                 order by next_event.captured_at,next_event.id
                 limit 1
               ) me
               where me.owner_user_id=$4 and me.visibility=$5
                 and me.invalidated_at is null and me.personal_deleted_at is null
                 and me.include_in_lcm=true
                 and pds_session_recall_ready(me.session_id)
                 and ${semanticMemoryEventEligibleSql("me")}`,
              [
                nodeId,
                boundary.session_id,
                boundary.id,
                ownerUserId,
                input.visibility
              ]
            );
          }

          for (
            let sourceOrder = 0;
            sourceOrder < span.length;
            sourceOrder += 1
          ) {
            await client.query(
              `
              insert into memory_node_sources (memory_node_id, memory_event_id, source_order)
              values ($1, $2, $3)
              on conflict do nothing
            `,
              [nodeId, span[sourceOrder]!.id, sourceOrder]
            );
          }
        }

        let rollupNodeId: string | null = null;
        const fanout = lcmDepthOneFanout();
        const unparented = await client.query<{
          id: string;
          owner_user_id: string | null;
          session_id: string | null;
          depth: number;
          summary_text: string;
          source_items_json: LcmSourceItem[];
        }>(
          `
          select mn.id, mn.owner_user_id, mn.session_id, mn.depth, mn.summary_text, mn.source_items_json
          from memory_nodes mn
          left join memory_node_children mnc on mnc.child_memory_node_id = mn.id
          where mn.invalidated_at is null and mn.personal_deleted_at is null
            and mn.kind = 'leaf'
            and mn.depth = 0
            and mnc.parent_memory_node_id is null
            and mn.visibility = $1
            and mn.owner_user_id = $2
            and mn.work_class = $3
            and ($4::uuid is null or mn.session_id = $4)
            and not exists (
              select 1
              from memory_replicas target_replica
              join local_captured_session_logical_memories target_source
                on target_source.logical_memory_id=target_replica.logical_memory_id
              where target_source.local_session_id = mn.session_id
                and target_replica.replica_role = 'target'
            )
          -- Leaves made in one compaction share created_at (transaction time)
          -- and have random ids, so order by the source time they cover.
          order by mn.source_span_start asc nulls last,
            mn.source_span_end asc nulls last, mn.created_at asc, mn.id asc
        `,
          [input.visibility, ownerUserId, workClass, input.sessionId ?? null]
        );
        const hydratedUnparentedRows = await hydrateRepositoryMemoryNodeRows(
          client,
          unparented.rows
        );
        const unparentedBySession = new Map<string, typeof unparented.rows>();
        for (const row of hydratedUnparentedRows) {
          const key = lcmSessionKeyForNodeRow(row);
          const group = unparentedBySession.get(key);
          if (group) {
            group.push(row);
          } else {
            unparentedBySession.set(key, [row]);
          }
        }
        const children = [...unparentedBySession.values()].find((group) =>
          input.force && input.requestedRepresentation === "lcm_rollups"
            ? group.length > 0
            : group.length >= fanout
        );
        if (children) {
          const rollupChildren = children.slice(
            0,
            input.force && input.requestedRepresentation === "lcm_rollups"
              ? Math.min(children.length, fanout)
              : fanout
          );
          const rollupSummary = rollupSummaryText(rollupChildren);
          const childSourceItems: LcmSourceItem[] = rollupChildren.map(
            (child, position) => ({
              kind: "lcm_child",
              nodeId: child.id,
              position,
              text: child.summary_text,
              payload: {
                depth: child.depth,
                lcmSessionKey: lcmSessionKeyForNodeRow(child)
              }
            })
          );
          const eventSourceItems = rollupChildren.flatMap((child) =>
            Array.isArray(child.source_items_json)
              ? child.source_items_json
              : []
          );
          const childSourceItemsForStorage = suppressPlaintextPayload
            ? encryptedMemoryNodeJsonMarker()
            : childSourceItems;
          const rollupSummaryForStorage = suppressPlaintextPayload
            ? ENCRYPTED_MEMORY_NODE_TEXT
            : rollupSummary;
          const rollup = await client.query<{ id: string }>(
            `
            insert into memory_nodes (
              owner_user_id,
              session_id,
              created_by_user_id,
              visibility,
              kind,
              depth,
              summary_text,
              body_text,
              capture_method,
              lcm_algorithm_version,
              source_items_json,
              source_event_count,
              source_token_estimate,
              summary_token_estimate,
              source_hash,
              work_class
            )
            values ($1, $2, $3, $4, 'rollup', 1, $5, $5, 'mcp', 'depth1-child-rollup-v1', $6::jsonb, $7, $8, $9, $10, $11)
            on conflict (source_hash) where source_hash is not null
            do update set
              owner_user_id = excluded.owner_user_id,
              session_id = excluded.session_id,
              created_by_user_id = excluded.created_by_user_id,
              visibility = excluded.visibility,
              summary_text = excluded.summary_text,
              body_text = excluded.body_text,
              source_items_json = excluded.source_items_json,
              source_event_count = excluded.source_event_count,
              source_token_estimate = excluded.source_token_estimate,
              summary_token_estimate = excluded.summary_token_estimate,
              work_class = excluded.work_class,
              invalidated_at = null,
              invalidation_reason = null,
              updated_at = now()
            returning id
          `,
            [
              ownerUserId,
              rollupChildren[0]!.session_id,
              actor.userId,
              input.visibility,
              rollupSummaryForStorage,
              JSON.stringify(childSourceItemsForStorage),
              eventSourceItems.length,
              sourceItemsTokenEstimate(eventSourceItems, tokenModel),
              estimateTokens(rollupSummary, { model: tokenModel }),
              sourceHash(
                "memory_node",
                rollupChildren.map((child) => child.id).join(","),
                rollupSummary
              ),
              workClass
            ]
          );
          rollupNodeId =
            rollup.rows[0]?.id ??
            (
              await client.query<{ id: string }>(
                `
                select id
                from memory_nodes
                where source_hash = $1
                limit 1
              `,
                [
                  sourceHash(
                    "memory_node",
                    rollupChildren.map((child) => child.id).join(","),
                    rollupSummary
                  )
                ]
              )
            ).rows[0]!.id;
          if (suppressPlaintextPayload && options.envelopeEncryptionProvider) {
            await client.query(
              `
              update memory_nodes
              set
                summary_text = $2,
                body_text = $2,
                source_items_json = $3::jsonb
              where id = $1
            `,
              [
                rollupNodeId,
                ENCRYPTED_MEMORY_NODE_TEXT,
                JSON.stringify(encryptedMemoryNodeJsonMarker())
              ]
            );
            await persistEncryptedMemoryNodeFields(
              client,
              options.envelopeEncryptionProvider,
              {
                ownerUserId,
                visibility: input.visibility,
                nodeId: rollupNodeId,
                summaryText: rollupSummary,
                bodyText: rollupSummary,
                sourceItems: childSourceItems
              }
            );
          }
          for (
            let childOrder = 0;
            childOrder < rollupChildren.length;
            childOrder += 1
          ) {
            await client.query(
              `
              insert into memory_node_children (parent_memory_node_id, child_memory_node_id, child_order)
              values ($1, $2, $3)
              on conflict do nothing
            `,
              [rollupNodeId, rollupChildren[childOrder]!.id, childOrder]
            );
          }
          const sourceEventIds = eventSourceItems
            .filter((item) => item.kind === "memory_event" && item.sourceId)
            .map((item) => item.sourceId!);
          for (
            let sourceOrder = 0;
            sourceOrder < sourceEventIds.length;
            sourceOrder += 1
          ) {
            await client.query(
              `
              insert into memory_node_sources (memory_node_id, memory_event_id, source_order)
              values ($1, $2, $3)
              on conflict do nothing
            `,
              [rollupNodeId, sourceEventIds[sourceOrder]!, sourceOrder]
            );
          }
        }

        await client.query("commit");
        return { leafNodeIds, rollupNodeId } satisfies CompactionResult;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },

    async expandMemoryNode(nodeId, actor, input = {}) {
      const projected = projectPersonalSelectionQuery(actor.userId, input);
      input = projected.input;
      const selection = projected.selection;
      const searchDomain = input.searchDomain ?? "global";
      if (searchDomain === "session" && !input.sessionId) {
        throw new Error("Session-scoped memory expansion requires sessionId");
      }
      if (
        searchDomain === "project" &&
        !input.projectId &&
        !selection.namedProjectIds?.length
      ) {
        throw new Error("Project-scoped memory expansion requires projectId");
      }
      const now = new Date();
      const sourceAfter = input.recentDays
        ? new Date(now.getTime() - input.recentDays * 24 * 60 * 60 * 1000)
        : input.sourceAfter
          ? new Date(input.sourceAfter)
          : null;
      const sourceBefore = input.sourceBefore
        ? new Date(input.sourceBefore)
        : null;
      if (
        input.recentDays !== undefined &&
        (input.sourceAfter !== undefined || input.sourceBefore !== undefined)
      ) {
        throw new Error(
          "recentDays cannot be combined with explicit sourceAfter/sourceBefore bounds"
        );
      }
      if (sourceAfter && Number.isNaN(sourceAfter.getTime())) {
        throw new Error("sourceAfter must be a valid timestamp");
      }
      if (sourceBefore && Number.isNaN(sourceBefore.getTime())) {
        throw new Error("sourceBefore must be a valid timestamp");
      }
      if (sourceAfter && sourceBefore && sourceAfter >= sourceBefore) {
        throw new Error("sourceAfter must be earlier than sourceBefore");
      }
      const visibleNode = await pool.query<{
        id: string;
        owner_user_id: string | null;
        visibility: Visibility;
        source_items_json: LcmSourceItem[];
      }>(
        `
        select mn.id, mn.owner_user_id, mn.visibility, mn.source_items_json
        from memory_nodes mn
        where mn.id = $2
          and mn.invalidated_at is null
          and mn.visibility = 'personal'
          and mn.owner_user_id = $1
          and mn.personal_deleted_at is null
        limit 1
      `,
        [actor.userId, nodeId]
      );
      const node = visibleNode.rows[0];
      if (!node) {
        const curated =
          await curatedMemoryRepository.expandCuratedMemoryRetrieval(
            actor,
            nodeId,
            {
              searchDomain,
              personalSelection: input.personalSelection,
              projectId: input.projectId,
              sessionId: input.sessionId,
              sourceAfter: sourceAfter?.toISOString(),
              sourceBefore: sourceBefore?.toISOString()
            }
          );
        if (curated) {
          return curated;
        }
        throw new Error("Memory node not found or not visible");
      }

      const sources = await pool.query<{
        id: string;
        owner_user_id: string | null;
        visibility: Visibility;
        event_type: MemoryEventType;
        session_id: string | null;
        turn_id: string | null;
        payload: {
          actor?: MemoryActor;
          content?: string;
          contentEncrypted?: boolean;
          metadata?: Record<string, unknown>;
          rawEventType?: string;
          projectId?: string;
        };
        created_at: Date;
        captured_at: Date;
        source_event_time: Date | null;
      }>(
        `
        ${personalNodeLineageSql("$1::uuid", "$3")}
        select distinct me.id,me.owner_user_id,me.visibility,me.event_type,me.session_id,me.turn_id,me.payload,me.created_at,me.captured_at,me.source_event_time
        from selection_nodes lineage join memory_node_sources ref on ref.memory_node_id=lineage.id
        join memory_events me on me.id=ref.memory_event_id
        left join sessions source_session on source_session.id=me.session_id
        where me.owner_user_id=$2 and me.visibility='personal'
          and me.invalidated_at is null and me.personal_deleted_at is null
          and (me.include_in_embedding=true or me.include_in_lcm=true)
          and ${semanticMemoryEventEligibleSql("me")}
          and ${personalSourceSelectionSql("source_session", "$3")}
          and ($4::timestamptz is null or coalesce(me.source_event_time, me.captured_at) >= $4)
          and ($5::timestamptz is null or coalesce(me.source_event_time, me.captured_at) < $5)
        order by me.captured_at,me.id
      `,
        [
          nodeId,
          actor.userId,
          JSON.stringify(selection),
          sourceAfter,
          sourceBefore
        ]
      );
      const hydratedSources = await Promise.all(
        sources.rows.map(async (source) => {
          if (
            (source.payload.content &&
              source.payload.content !== ENCRYPTED_MEMORY_EVENT_TEXT) ||
            !hasMemoryEventEncryptionProvider ||
            source.payload.contentEncrypted !== true
          ) {
            return source;
          }
          const payload = await decryptAuthorizedMemoryEventPayload(
            pool,
            await resolveMemoryEventEncryptionProvider(source.id),
            {
              ownerUserId: source.owner_user_id,
              memoryEventId: source.id
            }
          );
          return payload
            ? {
                ...source,
                payload
              }
            : source;
        })
      );
      const supportingRows =
        hydratedSources.length > 0
          ? await pool.query<{
              memory_event_id: string;
              conversation_item_id: string;
              owner_user_id: string | null;
              source_role: string | null;
              source_event_type: string | null;
              source_record_type: string;
              raw_json: unknown;
              raw_text: string | null;
              metadata: Record<string, unknown> | null;
            }>(
              `
		              select
		                mes.memory_event_id,
		                ci.id as conversation_item_id,
		                ci.owner_user_id,
		                mes.source_role,
		                ci.source_event_type,
		                ci.source_record_type,
	                ci.raw_json,
	                ci.raw_text,
	                ci.metadata
	              from memory_event_sources mes
	              join conversation_items ci on ci.id = mes.conversation_item_id
                  left join sessions s on s.id=ci.session_id
	              where mes.memory_event_id = any($1::uuid[])
	                and mes.source_role = $2
	                and ci.visibility = 'personal'
	                and ci.owner_user_id = $3
                    and ci.personal_deleted_at is null and ci.memory_excluded_at is null
                    and not ${approvalConversationItemSql("ci")}
                    and ${personalSourceSelectionSql("s", "$4")}
                    and ($5::timestamptz is null or coalesce(ci.event_time,ci.observed_at,ci.created_at) >= $5)
                    and ($6::timestamptz is null or coalesce(ci.event_time,ci.observed_at,ci.created_at) < $6)
	              order by mes.memory_event_id, mes.source_order asc, ci.id asc
	            `,
              [
                hydratedSources.map((source) => source.id),
                SUPPORTING_CONTEXT_SOURCE_ROLE,
                actor.userId,
                JSON.stringify(selection),
                sourceAfter,
                sourceBefore
              ]
            )
          : { rows: [] };
      const supportingContextByEventId = new Map<
        string,
        SupportingContextItem[]
      >();
      for (const row of supportingRows.rows) {
        const encryptedColumns = encryptedConversationItemSource(row).columns;
        if (encryptedColumns.size > 0 && !options.envelopeEncryptionProvider) {
          throw new Error(
            "Envelope encryption provider is required to expand encrypted supporting context"
          );
        }
        const decryptedRawJson = encryptedColumns.has("raw_json")
          ? await decryptAuthorizedEncryptedFieldPayload(
              pool,
              options.envelopeEncryptionProvider,
              {
                ownerUserId: row.owner_user_id,
                sourceTable: "conversation_items",
                sourceId: row.conversation_item_id,
                sourceColumn: "raw_json"
              }
            )
          : row.raw_json;
        const decryptedRawText = encryptedColumns.has("raw_text")
          ? await decryptAuthorizedEncryptedFieldPayload(
              pool,
              options.envelopeEncryptionProvider,
              {
                ownerUserId: row.owner_user_id,
                sourceTable: "conversation_items",
                sourceId: row.conversation_item_id,
                sourceColumn: "raw_text"
              }
            )
          : row.raw_text;
        if (
          (encryptedColumns.has("raw_json") && decryptedRawJson === null) ||
          (encryptedColumns.has("raw_text") && decryptedRawText === null)
        ) {
          throw new Error("Encrypted supporting context source is missing");
        }
        const text =
          conversationItemContent({
            source_event_type: row.source_event_type,
            source_record_type: row.source_record_type,
            metadata: row.metadata,
            raw_json: decryptedRawJson ?? row.raw_json,
            raw_text:
              typeof decryptedRawText === "string"
                ? decryptedRawText
                : row.raw_text
          }) ?? "";
        if (!text.trim()) {
          continue;
        }
        const item: SupportingContextItem = {
          sourceId: row.conversation_item_id,
          sourceRole: SUPPORTING_CONTEXT_SOURCE_ROLE,
          contextKind: IDE_CLIENT_CONTEXT_KIND,
          label: "IDE/client context",
          text: text.trim()
        };
        supportingContextByEventId.set(row.memory_event_id, [
          ...(supportingContextByEventId.get(row.memory_event_id) ?? []),
          item
        ]);
      }
      const eventSourceItems: LcmSourceItem[] = hydratedSources.map(
        (source, position) => ({
          kind: "memory_event",
          sourceTable: "memory_events",
          sourceId: source.id,
          visibility: source.visibility,
          actor: source.payload.actor,
          turnId: source.turn_id,
          createdAt: source.captured_at.toISOString(),
          occurredAt: (
            source.source_event_time ?? source.captured_at
          ).toISOString(),
          capturedAt: source.captured_at.toISOString(),
          text: codexIdePromptUserText(
            memoryEventLcmContent(source.payload) ?? ""
          ),
          payload: lcmSourcePayloadForEvent(source),
          ...(supportingContextByEventId.has(source.id)
            ? {
                supportingContext: supportingContextByEventId.get(source.id)
              }
            : {}),
          position
        })
      );
      const children = await loadPersonalExpansionChildren(
        pool,
        nodeId,
        selection,
        sourceAfter,
        sourceBefore
      );
      const hydratedChildren = await hydrateRepositoryMemoryNodeRows(
        pool,
        children.rows
      );
      const childItems: LcmSourceItem[] = hydratedChildren.map((child) => ({
        kind: "lcm_child",
        nodeId: child.id,
        text: child.summary_text,
        sourceGeneration: child.summary_embedding_revision,
        position: child.child_order
      }));
      const messageItems = await loadPersonalExpansionMessages(pool, {
        nodeId,
        selection,
        after: sourceAfter,
        before: sourceBefore,
        decryptMessage: (id) =>
          decryptAuthorizedEncryptedFieldPayload(
            pool,
            options.envelopeEncryptionProvider,
            {
              ownerUserId: actor.userId,
              sourceTable: "messages",
              sourceId: id,
              sourceColumn: "content"
            }
          )
      });
      return {
        nodeId,
        visibility: node.visibility,
        sourceItems: [...childItems, ...messageItems, ...eventSourceItems],
        sources: hydratedSources.map(mapMemoryEvent)
      } satisfies ExpandedMemoryNode;
    },
    async notifyPersonalNoteChanged(actor, messageId, operation) {
      await pool.query(`select pg_notify('koed_graph_updates',$1)`, [
        JSON.stringify({
          table: "personal_notes",
          operation,
          id: messageId,
          ownerUserId: actor.userId,
          visibility: "personal",
          changedAt: new Date().toISOString()
        })
      ]);
    }
  };
  return repository;
};

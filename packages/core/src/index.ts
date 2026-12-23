import { Tiktoken } from "js-tiktoken/lite";
import cl100k from "js-tiktoken/ranks/cl100k_base";
import o200k from "js-tiktoken/ranks/o200k_base";
import { z } from "zod";
import type {
  AiClientSourceRuntime,
  PersonalSelectionSnapshot
} from "@koed-labs/shared";

export {
  combineAuthorizedRecall,
  type AuthorizedRecallPage
} from "./combined-recall.js";

export {
  LCM_STRUCTURED_SUMMARY_SCHEMA_VERSION,
  LCM_LEXICAL_ANCHOR_MAX_COUNT,
  LCM_LEXICAL_ANCHOR_MAX_LENGTH,
  LCM_LEXICAL_ANCHOR_CANDIDATE_MAX_COUNT,
  LCM_LEXICAL_ANCHOR_CANDIDATE_MAX_LENGTH,
  lcmLexicalAnchorGroundingPayloads,
  normalizeStoredLcmSummary,
  parseStructuredLcmSummary,
  parseStructuredLcmSummaryCandidate,
  structuredLcmSummaryCandidateSchema,
  structuredLcmSummarySchema,
  validateLcmLexicalAnchors
} from "./lcm-summary-contract.js";
export type {
  LcmLexicalAnchorSourceItem,
  RejectedLcmLexicalAnchor,
  StoredLcmSummaryInput,
  StructuredLcmSummary
} from "./lcm-summary-contract.js";

export {
  assessTeamVisibleSourceBoundary,
  requireAuthorizedTeamVisibleSourceBoundary,
  teamVisibleSourceItemSessionId
} from "./team-source-boundary.js";
export { resolveTeamWorkspaceAuthorization } from "./team-workspace-authorization.js";
export type {
  AuthorizedTeamVisibleSourceItem,
  RejectedTeamVisibleSourceItem,
  TeamVisibleShareGrantBoundary,
  TeamVisibleSourceBoundary,
  TeamVisibleSourceBoundaryAssessment,
  TeamVisibleSourceBoundaryRejectionReason,
  TeamVisibleSummaryProvenance
} from "./team-source-boundary.js";
export type {
  TeamWorkspaceAccessBoundary,
  TeamWorkspaceAuthorizationDecision,
  TeamWorkspaceAuthorizationRejectionReason
} from "./team-workspace-authorization.js";

export type TokenizerEncoding = "o200k_base" | "cl100k_base";
export type TokenizerName = "js-tiktoken" | "heuristic";

export interface TokenCountOptions {
  model?: string;
  encoding?: TokenizerEncoding;
}

export interface TokenChunkOptions extends TokenCountOptions {
  maxTokens: number;
  overlapTokens?: number;
}

export interface TokenEncodingResolution {
  model: string;
  encoding: TokenizerEncoding;
  exactModelMatch: boolean;
}

export interface TokenCountResult extends TokenEncodingResolution {
  tokens: number;
  tokenizer: TokenizerName;
}

export const DEFAULT_CODEX_TOKEN_MODEL = "gpt-5.4-mini";
export const TOKEN_COUNTER_CONTRACT_VERSION = "koed-token-counter-v1";

export const tokenCounterIdentity = (
  result: Pick<TokenCountResult, "tokenizer" | "encoding">
): string =>
  `${TOKEN_COUNTER_CONTRACT_VERSION}:${result.tokenizer}:${result.encoding}`;

export interface CodexIdePromptParts {
  ideContext: string;
  userPrompt: string;
}

const CODEX_IDE_CONTEXT_HEADER = /^#{0,6}\s*Context from my IDE setup:\s*$/i;
const CODEX_IDE_REQUEST_HEADER = /^#{0,6}\s*My request for Codex:\s*$/gim;
const CODEX_IDE_CONTEXT_SECTION =
  /^#{0,6}\s*(Active file|Open tabs|Selected text|Selected file):.*$/im;
const CODEX_IDE_IMAGE_TAG = /<image\b[\s\S]*?<\/image>/gi;
const CODEX_IDE_IMAGE_TAGS_ONLY = /^(?:\s*<image\b[\s\S]*?<\/image>\s*)+$/i;
const CODEX_ENVIRONMENT_CONTEXT_ONLY =
  /^(?:<environment_context\b[^>]*>[\s\S]*?<\/environment_context>\s*)+$/i;

const codexIdeContextStart = (value: string): number | null => {
  let offset = 0;
  for (const line of value.split("\n")) {
    if (CODEX_IDE_CONTEXT_HEADER.test(line)) {
      const prefix = value.slice(0, offset).trim();
      return !prefix || CODEX_ENVIRONMENT_CONTEXT_ONLY.test(prefix)
        ? offset
        : null;
    }
    offset += line.length + 1;
  }
  return null;
};

export const splitCodexIdePrompt = (
  value: string
): CodexIdePromptParts | null => {
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  const contextStart = codexIdeContextStart(normalized);
  if (contextStart === null) {
    return null;
  }
  const prompt = normalized.slice(contextStart);

  const requestHeader = [...prompt.matchAll(CODEX_IDE_REQUEST_HEADER)].at(-1);
  if (!requestHeader || requestHeader.index === undefined) {
    return null;
  }

  const headerStart = requestHeader.index;
  const headerEnd = headerStart + requestHeader[0].length;
  const ideContext = prompt.slice(0, headerStart).trim();
  if (!CODEX_IDE_CONTEXT_SECTION.test(ideContext)) {
    return null;
  }
  const rawUserPrompt = prompt.slice(headerEnd).trim();
  const userPrompt = CODEX_IDE_IMAGE_TAGS_ONLY.test(rawUserPrompt)
    ? rawUserPrompt.replace(CODEX_IDE_IMAGE_TAG, "").trim()
    : rawUserPrompt;
  return ideContext && (userPrompt || rawUserPrompt)
    ? { ideContext, userPrompt }
    : null;
};

export const codexIdePromptUserText = (value: string): string =>
  splitCodexIdePrompt(value)?.userPrompt ?? value;

const explicitCodexModelEncodings = new Map<string, TokenizerEncoding>([
  ["gpt-5.5", "o200k_base"],
  ["gpt-5.4", "o200k_base"],
  ["gpt-5.4-mini", "o200k_base"],
  ["gpt-5.3-codex", "o200k_base"],
  ["gpt-5.3-codex-spark", "o200k_base"],
  ["gpt-5.2", "o200k_base"],
  ["gpt-5.2-codex", "o200k_base"],
  ["gpt-5.1", "o200k_base"],
  ["gpt-5.1-codex", "o200k_base"],
  ["gpt-5.1-codex-mini", "o200k_base"],
  ["gpt-5", "o200k_base"],
  ["gpt-5-codex", "o200k_base"],
  ["codex-mini-latest", "o200k_base"],
  ["gpt-4.1", "o200k_base"],
  ["gpt-4.1-mini", "o200k_base"],
  ["gpt-4.1-nano", "o200k_base"],
  ["gpt-4o", "o200k_base"],
  ["gpt-4o-mini", "o200k_base"],
  ["o1", "o200k_base"],
  ["o1-mini", "o200k_base"],
  ["o1-preview", "o200k_base"],
  ["o1-pro", "o200k_base"],
  ["o3", "o200k_base"],
  ["o3-mini", "o200k_base"],
  ["o3-pro", "o200k_base"],
  ["o4-mini", "o200k_base"],
  ["gpt-4", "cl100k_base"],
  ["gpt-4-turbo", "cl100k_base"],
  ["gpt-3.5-turbo", "cl100k_base"]
]);

const tokenizers = new Map<TokenizerEncoding, Tiktoken>();
const tokenRanks = { cl100k_base: cl100k, o200k_base: o200k };
const rankIndexes = new Map<TokenizerEncoding, Map<string, number>>();

// Index the bundled vocabulary, never source text. The lite format stores
// each run as "! <first rank> <base64 bytes> ...".
const rankIndex = (encoding: TokenizerEncoding) => {
  const existing = rankIndexes.get(encoding);
  if (existing) return existing;
  const index = new Map<string, number>();
  for (const line of tokenRanks[encoding].bpe_ranks.split("\n")) {
    if (!line) continue;
    const [marker, first, ...tokens] = line.split(" ");
    const offset = Number(first);
    if (marker !== "!" || !Number.isSafeInteger(offset) || !tokens.length)
      throw new Error("Unknown tokenizer rank format");
    tokens.forEach((token, i) => index.set(token, offset + i));
  }
  rankIndexes.set(encoding, index);
  return index;
};

const pieceEncoder = new TextEncoder();

// Each BPE merge joins adjacent bytes. For a short piece, the vocabulary
// restricted to all byte substrings therefore contains every possible merge,
// including fragments inside multi-byte characters. Preserve original ranks
// and let the same tokenizer perform the merges.
const coldPieceCount = (
  encoding: TokenizerEncoding,
  piece: string,
  budget: { remaining: number }
): number | undefined => {
  if (piece.length > 32) return;
  const bytes = pieceEncoder.encode(piece);
  if (bytes.length > 32) return;
  const binary = String.fromCharCode(...bytes);
  const index = rankIndex(encoding);
  if (index.has(btoa(binary))) return 1;
  budget.remaining -= (bytes.length * (bytes.length + 1)) / 2;
  if (budget.remaining < 0) return;
  let ranks = "";
  for (let i = 0; i < binary.length; i++) {
    for (let j = i + 1; j <= binary.length; j++) {
      const token = btoa(binary.slice(i, j));
      const rank = index.get(token);
      if (rank !== undefined) ranks += `! ${rank} ${token}\n`;
    }
  }
  return new Tiktoken({ ...tokenRanks[encoding], bpe_ranks: ranks }).encode(
    piece
  ).length;
};

const normalizeModel = (model?: string): string =>
  (model?.trim() || DEFAULT_CODEX_TOKEN_MODEL).toLowerCase();

const fallbackTokenCount = (text: string): number =>
  Math.ceil(text.trim().length / 4);

const tokenizerForEncoding = (encoding: TokenizerEncoding): Tiktoken => {
  const existing = tokenizers.get(encoding);
  if (existing) {
    return existing;
  }
  rankIndexes.delete(encoding);
  const tokenizer = new Tiktoken(tokenRanks[encoding]);
  tokenizers.set(encoding, tokenizer);
  return tokenizer;
};

export const resolveTokenEncodingForModel = (
  model?: string,
  encoding?: TokenizerEncoding
): TokenEncodingResolution => {
  const normalizedModel = normalizeModel(model);
  if (encoding) {
    return {
      model: normalizedModel,
      encoding,
      exactModelMatch: false
    };
  }

  const explicitEncoding = explicitCodexModelEncodings.get(normalizedModel);
  if (explicitEncoding) {
    return {
      model: normalizedModel,
      encoding: explicitEncoding,
      exactModelMatch: true
    };
  }

  if (
    normalizedModel.startsWith("gpt-5") ||
    normalizedModel.startsWith("gpt-4.1") ||
    normalizedModel.startsWith("gpt-4o") ||
    normalizedModel.startsWith("o1") ||
    normalizedModel.startsWith("o3") ||
    normalizedModel.startsWith("o4") ||
    normalizedModel.includes("codex")
  ) {
    return {
      model: normalizedModel,
      encoding: "o200k_base",
      exactModelMatch: false
    };
  }

  if (
    normalizedModel.startsWith("gpt-4") ||
    normalizedModel.startsWith("gpt-3.5")
  ) {
    return {
      model: normalizedModel,
      encoding: "cl100k_base",
      exactModelMatch: false
    };
  }

  return {
    model: normalizedModel,
    encoding: "o200k_base",
    exactModelMatch: false
  };
};

export const countTokensForModel = (
  text: string,
  options: TokenCountOptions = {}
): TokenCountResult => {
  const resolution = resolveTokenEncodingForModel(
    options.model,
    options.encoding
  );
  try {
    return {
      ...resolution,
      tokens: tokenizerForEncoding(resolution.encoding).encode(text).length,
      tokenizer: "js-tiktoken"
    };
  } catch {
    return {
      ...resolution,
      tokens: fallbackTokenCount(text),
      tokenizer: "heuristic"
    };
  }
};

// A tokenizer applies byte-pair encoding independently to each regex match.
// Retain only counts for this pass. Never split the input for actual chunking.
export const createBatchTokenCounter = (): typeof countTokensForModel => {
  const sampleSize = 2048;
  const budget = { remaining: 12_000 };
  const caches = new Map<
    TokenizerEncoding,
    {
      sample: Set<string>;
      sampled: number;
      lookups: number;
      misses: number;
      counts?: Map<string, number>;
    }
  >();
  let remaining = 1_000_000;
  return (text, options = {}) => {
    const resolution = resolveTokenEncodingForModel(
      options.model,
      options.encoding
    );
    const { encoding } = resolution;
    const ranks = tokenRanks[encoding];
    const tokenizer = tokenizers.get(encoding);
    let cache = caches.get(encoding);
    if (
      (cache?.sampled === sampleSize && !cache.counts) ||
      (tokenizer && text.length < 64) ||
      text.length > remaining ||
      Object.keys(ranks.special_tokens).some((token) => text.includes(token))
    ) {
      return countTokensForModel(text, options);
    }
    // Sliced strings can keep their entire input alive.
    remaining -= text.length;
    if (!cache) {
      cache = { sample: new Set(), sampled: 0, lookups: 0, misses: 0 };
      caches.set(encoding, cache);
    }
    try {
      const pieces = new RegExp(ranks.pat_str, "gu");
      if (!tokenizer && !cache.counts) {
        // Avoid building both indexes for a large, high-diversity first input.
        if (text.length >= 1024) {
          const probe = new Set<string>();
          for (const match of text.matchAll(pieces)) {
            probe.add(match[0]);
            if (probe.size >= 96) return countTokensForModel(text, options);
            if (match.index >= 1024) break;
          }
        }
        cache.counts = new Map();
      }
      // Only pay for separate encode calls when most pieces repeat. Count
      // the sampled inputs in the ordinary way while deciding.
      if (!cache.counts) {
        for (const match of text.matchAll(pieces)) {
          cache.sample.add(match[0]);
          if (++cache.sampled === sampleSize) {
            if (cache.sample.size < cache.sampled / 3) cache.counts = new Map();
            cache.sample.clear();
            break;
          }
        }
        return countTokensForModel(text, options);
      }
      const { counts } = cache;
      const isolated = new RegExp(ranks.pat_str, "u");
      let tokens = 0;
      let offset = 0;
      for (const match of text.matchAll(pieces)) {
        const piece = match[0];
        if (match.index !== offset) return countTokensForModel(text, options);
        offset += piece.length;
        let count = counts.get(piece);
        // A repetitive prelude can be followed by unrelated code or logs.
        // Use short windows so earlier hits cannot mask a change in the input.
        if (tokenizer) {
          if (count === undefined) cache.misses++;
          if (++cache.lookups === 256) {
            if (cache.misses * 3 >= cache.lookups) {
              cache.counts = undefined;
              cache.sampled = sampleSize;
              return countTokensForModel(text, options);
            }
            cache.lookups = 0;
            cache.misses = 0;
          }
        }
        if (count === undefined) {
          // A lookahead can change the boundary when read out of context.
          if (isolated.exec(piece)?.[0] !== piece) {
            return countTokensForModel(text, options);
          }
          count = tokenizer
            ? tokenizer.encode(piece).length
            : coldPieceCount(encoding, piece, budget);
          if (count === undefined) {
            cache.counts = undefined;
            return countTokensForModel(text, options);
          }
          if (piece.length < 80 && counts.size < 20_000)
            counts.set(piece, count);
        }
        tokens += count;
      }
      if (offset === text.length)
        return { ...resolution, tokens, tokenizer: "js-tiktoken" };
    } catch {
      // Preserve the usual fallback for an unencodable input.
    }
    return countTokensForModel(text, options);
  };
};

export const chunkTextForModel = (
  text: string,
  options: TokenChunkOptions
): string[] => {
  const maxTokens = Math.floor(options.maxTokens);
  if (!Number.isFinite(maxTokens) || maxTokens < 1) {
    throw new Error("maxTokens must be a positive integer");
  }

  const normalizedText = text.trim();
  if (normalizedText.length === 0) {
    return [];
  }

  const resolution = resolveTokenEncodingForModel(
    options.model,
    options.encoding
  );
  const overlapTokens = Math.max(
    0,
    Math.min(Math.floor(options.overlapTokens ?? 0), maxTokens - 1)
  );
  const stride = maxTokens - overlapTokens;

  try {
    const tokenizer = tokenizerForEncoding(resolution.encoding);
    const tokens = tokenizer.encode(normalizedText);
    if (tokens.length <= maxTokens) {
      return [normalizedText];
    }

    const chunks: string[] = [];
    for (let start = 0; start < tokens.length; start += stride) {
      const end = Math.min(start + maxTokens, tokens.length);
      const chunk = tokenizer.decode(tokens.slice(start, end)).trim();
      if (chunk.length > 0) {
        chunks.push(chunk);
      }
      if (end >= tokens.length) {
        break;
      }
    }
    return chunks;
  } catch {
    const words = normalizedText.split(/\s+/);
    const chunks: string[] = [];
    let current: string[] = [];

    for (const word of words) {
      const candidate = current.length > 0 ? [...current, word] : [word];
      if (
        current.length > 0 &&
        fallbackTokenCount(candidate.join(" ")) > maxTokens
      ) {
        chunks.push(current.join(" "));
        current = [word];
      } else {
        current = candidate;
      }
    }

    if (current.length > 0) {
      chunks.push(current.join(" "));
    }

    return chunks;
  }
};

export const memoryScopeSchema = z.literal("personal");
export type MemoryScope = z.infer<typeof memoryScopeSchema>;
export const memorySearchDomainSchema = z.enum([
  "global",
  "project",
  "session"
]);
export type MemorySearchDomain = z.infer<typeof memorySearchDomainSchema>;

export const memorySourceInputSchema = z.object({
  text: z.string().min(1),
  scope: memoryScopeSchema.default("personal"),
  project: z.string().optional(),
  thread: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});
export type MemorySourceInput = z.infer<typeof memorySourceInputSchema>;

export interface EmbeddingRequest {
  input: string;
  model?: string;
}

export interface EmbeddingResult {
  embedding: number[];
  model: string;
}

export interface RetrievalMetadata {
  retrievalMode: "semantic_vector" | "embedding_unavailable";
  vectorHitsCount: number;
  textHitsCount: number;
  embeddingModel: string | null;
  embeddingDimensions: number | null;
  /** False means zero hits cannot establish absence of relevant Memory. */
  semanticRetrievalComplete?: boolean;
  semanticRetrievalError?: string;
  databaseReads?: number;
  hydrationCount?: number;
  hydrationBytes?: number;
  decryptCount?: number;
  decryptBytes?: number;
  embeddingCalls?: number;
  embeddingTokens?: number | null;
  vectorCandidateCount?: number;
  searchPasses?: number;
  globalCandidateCount?: number;
  currentRepositoryCandidateCount?: number;

  temporalFilter?: {
    recentDays?: number;
    sourceAfter?: string;
    sourceBefore?: string;
  };
  stages?: Array<{
    name: string;
    ran: boolean;
    cancelled?: boolean;
    used: boolean;
    candidateCount: number;
    selectedCount: number;
    durationMs: number;
    candidateRetryDurationMs?: number;
    parallelGroup?: string;
    temporalFilterApplied?: boolean;

    parentNodeIds?: string[];
    topScore?: number;
    scoreThreshold?: number;
    countAboveThreshold?: number;
    maxAllowed?: number;
    rejectedCount?: number;
    candidateIds?: string[];
    error?: string;
  }>;
}

export interface MemorySearchResponse {
  results: MemorySearchResult[];
  metadata: RetrievalMetadata;
  projectStages?: Record<
    string,
    {
      limit: number;
      hits: MemorySearchResult[];
      retrieval: RetrievalMetadata;
    }
  >;
}

export interface MemoryEngine {
  remember(input: MemorySourceInput): Promise<{ memoryId: string }>;
  answer(
    question: string,
    scope: MemoryScope
  ): Promise<{
    answer: string;
    citations: MemorySearchResult["citation"][];
    evidenceBundle: AnswerEvidenceBundle;
  }>;
}

export interface LcmNode {
  id: string;
  depth: 0 | 1;
  kind: "leaf" | "rollup";
  scope: MemoryScope;
  summaryText: string;
  sourceItemIds: string[];
}

export type Visibility = "personal";
export type MemoryActor =
  | "user"
  | "assistant"
  | "agent"
  | "subagent"
  | "tool"
  | "system";
export type MemoryEventType =
  | "captured"
  | "invalidated"
  | "summarized"
  | "embedded";

export interface RequesterContext {
  userId: string;
}

export interface PersonalEventInput {
  requesterContext: RequesterContext;
  projectId: string;
  sessionId?: string;
  turnId?: string;
  actor: MemoryActor;
  eventType: string;
  content: string;
  metadata?: Record<string, unknown>;
  visibility?: Visibility;
  sourceRuntime?: AiClientSourceRuntime;
  captureMethod?: "transcript" | "mcp" | "web" | "api";
  idempotencyKey?: string;
  sourceHash?: string;
  capturedAt?: string;
  sourceEventTime?: string;
  sourceSequence?: number;
}

export interface SearchMemoryInput {
  requesterContext: RequesterContext;
  query: string;
  scope: MemoryScope;
  searchDomain?: MemorySearchDomain;
  sessionId?: string;
  projectId?: string;
  repositoryContext?: unknown;
  personalSelection?: PersonalSelectionSnapshot;
  maxSearchPasses?: 1 | 2;
  limit?: number;
  recentDays?: number;
  sourceAfter?: string;
  sourceBefore?: string;
  exactHints?: string[];
  retrievalStage?:
    | "score_scan"
    | "rollup_search"
    | "scoped_leaf_search"
    | "leaf_search"
    | "curated_memory_search"
    | "fresh_pending_search"
    | "raw_fallback_search";
  projectStageBudget?: number;
  parentNodeIds?: string[];
  strictLimit?: boolean;
  includeEventContext?: boolean;
}

export type AnswerMemoryInput = SearchMemoryInput;

export type MemoryWorkClass =
  | "interactive_recall_question"
  | "live_capture_projection"
  | "normal_embedding_lcm"
  | "historical_import_backfill";

export interface ScheduleCompactionInput {
  requesterContext: RequesterContext;
  visibility: Visibility;
  workClass?: MemoryWorkClass;
  sessionId?: string;
  finalize?: boolean;
  force?: boolean;
  requestedRepresentation?: "lcm_leaves" | "lcm_rollups";
}

export interface MemoryEventRecord {
  id: string;
  projectId: string;
  sessionId: string | null;
  turnId: string | null;
  actor: MemoryActor;
  eventType: string;
  content: string;
  metadata: Record<string, unknown>;
  tokenCount?: number | null;
  sealReason?: string | null;
  visibility: Visibility;
  ownerUserId: string | null;
  createdAt: string;
}

/**
 * Source facts retained while a retrieval result moves through candidate
 * fusion, expansion, evidence selection, citations, and encrypted traces.
 * Optional fields must be omitted when the source has no truthful value.
 */
export interface MemoryCandidateProvenance {
  sourceRevision?: number;
  sourceGeneration?: string | number;
  occurredAt?: string;
  capturedAt?: string;
  representation?: string;
  provenanceId?: string;
  provenance?: Record<string, unknown>;
  grantProvenance?: Record<string, unknown>;
  visibilityProvenance?: Record<string, unknown>;
  generationProvenance?: Record<string, unknown>;
}

export interface MemorySearchCitation extends MemoryCandidateProvenance {
  nodeId: string;
  sourceType?: "memory_node" | "memory_event" | "message" | "curated_memory";
  sourceId?: string;
  sourceChunkIndex?: number;
  sourceChunkCount?: number;
  retrievalStage?: string;
  parentNodeIds?: string[];
  visibility: Visibility;
}

export interface MemorySearchResult extends MemoryCandidateProvenance {
  nodeId: string;
  sourceType?: "memory_node" | "memory_event" | "message" | "curated_memory";
  sourceId?: string;
  sourceChunkIndex?: number;
  sourceChunkCount?: number;
  retrievalStage?: string;
  parentNodeIds?: string[];
  visibility: Visibility;
  summaryText: string;
  /** Complete authorized LCM text, or a source-filtered outline instead. */
  summaryRepresentation?: "complete_summary" | "filtered_sources";
  sourceItems?: LcmSourceItem[];
  lexicalAnchors?: string[];
  exactAnchorMatches?: string[];
  lcmNodeSummaryStatus?: "pending" | "summarized";
  lcmNodeSummaryModel?: string | null;
  score: number;
  citation: MemorySearchCitation;
  observedReferences?: MemorySearchCitation[];
}

export interface AnswerEvidenceBundle {
  query: string;
  instructions: string;
  evidence: MemorySearchResult[];
  retrieval: RetrievalMetadata;
}

export interface ExpandedMemoryNode {
  nodeId: string;
  visibility: Visibility;
  sourceItems: LcmSourceItem[];
  sources: MemoryEventRecord[];
}

export interface SupportingContextItem {
  sourceId: string;
  sourceRole: "supporting_context";
  contextKind: "ide_client_context";
  label: string;
  text: string;
}

export interface LcmSourceItem {
  kind:
    | "memory_event"
    | "message"
    | "tool_event"
    | "conversation_item"
    | "lcm_child";
  sourceTable?:
    | "memory_events"
    | "messages"
    | "tool_events"
    | "conversation_items";
  sourceId?: string;
  nodeId?: string;
  visibility?: Visibility;
  actor?: MemoryActor;
  turnId?: string | null;
  createdAt?: string;
  occurredAt?: string;
  capturedAt?: string;
  sourceRevision?: number;
  sourceGeneration?: string | number;
  text?: string;
  payload?: unknown;
  provenance?: Record<string, unknown>;
  grantProvenance?: Record<string, unknown>;
  visibilityProvenance?: Record<string, unknown>;
  generationProvenance?: Record<string, unknown>;
  supportingContext?: SupportingContextItem[];
  position: number;
}

export interface CompactionResult {
  leafNodeIds: string[];
  rollupNodeId: string | null;
}

export interface MemoryEngineRepository {
  createMemoryEvent(
    actor: RequesterContext,
    input: {
      projectId: string;
      sessionId?: string;
      turnId?: string;
      actor: MemoryActor;
      eventType: MemoryEventType;
      rawEventType: string;
      content: string;
      metadata?: Record<string, unknown>;
      visibility: Visibility;
      sourceRuntime?: AiClientSourceRuntime;
      captureMethod?: "transcript" | "mcp" | "web" | "api";
      idempotencyKey?: string;
      sourceHash?: string;
      capturedAt?: string;
      sourceEventTime?: string;
      sourceSequence?: number;
      tokenModel?: string;
      sealReason?: string;
    }
  ): Promise<MemoryEventRecord>;
  searchMemoryNodes(
    actor: RequesterContext,
    input: {
      scope: MemoryScope;
      query: string;
      searchDomain?: MemorySearchDomain;
      sessionId?: string;
      projectId?: string;
      repositoryContext?: unknown;
      personalSelection?: PersonalSelectionSnapshot;
      maxSearchPasses?: 1 | 2;
      limit?: number;
      recentDays?: number;
      sourceAfter?: string;
      sourceBefore?: string;
      exactHints?: string[];
      retrievalStage?: SearchMemoryInput["retrievalStage"];
      projectStageBudget?: number;
      parentNodeIds?: string[];
      strictLimit?: boolean;
      includeEventContext?: boolean;
    }
  ): Promise<MemorySearchResponse>;
  createLcmNodes(
    actor: RequesterContext,
    input: {
      visibility: Visibility;
      workClass?: MemoryWorkClass;
      sessionId?: string;
      finalize?: boolean;
      force?: boolean;
      requestedRepresentation?: "lcm_leaves" | "lcm_rollups";
    }
  ): Promise<CompactionResult>;
  expandMemoryNode(
    nodeId: string,
    actor: RequesterContext,
    input?: {
      searchDomain?: MemorySearchDomain;
      sessionId?: string;
      projectId?: string;
      personalSelection?: PersonalSelectionSnapshot;
      recentDays?: number;
      sourceAfter?: string;
      sourceBefore?: string;
    }
  ): Promise<ExpandedMemoryNode>;
}

const withRepository = <T extends { repository: MemoryEngineRepository }>(
  input: T
): [MemoryEngineRepository, Omit<T, "repository">] => {
  const { repository, ...rest } = input;
  return [repository, rest];
};

export const capturePersonalEvent = async (
  input: PersonalEventInput & { repository: MemoryEngineRepository }
): Promise<MemoryEventRecord> => {
  const [repository, event] = withRepository(input);
  return repository.createMemoryEvent(event.requesterContext, {
    ...event,
    eventType: "captured",
    rawEventType: event.eventType,
    visibility: event.visibility ?? "personal",
    sourceRuntime: event.sourceRuntime,
    captureMethod: event.captureMethod,
    idempotencyKey: event.idempotencyKey,
    sourceHash: event.sourceHash,
    capturedAt: event.capturedAt,
    sourceEventTime: event.sourceEventTime,
    sourceSequence: event.sourceSequence
  });
};

export const searchMemory = async (
  input: SearchMemoryInput & { repository: MemoryEngineRepository }
): Promise<MemorySearchResponse> => {
  const [repository, search] = withRepository(input);
  return repository.searchMemoryNodes(search.requesterContext, search);
};

export const answerMemory = async (
  input: AnswerMemoryInput & { repository: MemoryEngineRepository }
): Promise<{
  answer: string;
  citations: MemorySearchResult["citation"][];
  evidenceBundle: AnswerEvidenceBundle;
}> => {
  const [repository, answer] = withRepository(input);
  const search = await repository.searchMemoryNodes(
    answer.requesterContext,
    answer
  );
  const results = search.results;
  const instructions =
    "Codex should synthesize the final answer using only the cited evidence in this bundle. Cite each claim with the provided personal visibility and source id. If evidence has lcmNodeSummaryStatus=pending, say that the relevant LCM summary is still pending and rely on the exact source text cautiously instead of pretending the rollup is complete. If the evidence is insufficient, say what is missing instead of guessing.";
  const answerText =
    results.length === 0
      ? "No matching memory found."
      : [
          "Evidence bundle returned for Codex synthesis.",
          instructions,
          "",
          ...results.map((result, index) => {
            const pending =
              result.lcmNodeSummaryStatus === "pending"
                ? " pending_lcm_summary"
                : "";
            return `[${index + 1}] (${result.visibility}${pending}) ${result.summaryText}`;
          })
        ].join("\n");

  return {
    answer: answerText,
    citations: results.map((result) => result.citation),
    evidenceBundle: {
      query: answer.query,
      instructions,
      evidence: results,
      retrieval: search.metadata
    }
  };
};

export const expandMemoryNode = async (
  nodeId: string,
  requesterContext: RequesterContext & {
    repository: MemoryEngineRepository;
    searchDomain?: MemorySearchDomain;
    sessionId?: string;
    projectId?: string;
    recentDays?: number;
    sourceAfter?: string;
    sourceBefore?: string;
  }
): Promise<ExpandedMemoryNode> => {
  const { repository, ...actor } = requesterContext;
  return repository.expandMemoryNode(nodeId, actor, {
    searchDomain: requesterContext.searchDomain,
    sessionId: requesterContext.sessionId,
    projectId: requesterContext.projectId,
    recentDays: requesterContext.recentDays,
    sourceAfter: requesterContext.sourceAfter,
    sourceBefore: requesterContext.sourceBefore
  });
};

export const scheduleCompaction = async (
  input: ScheduleCompactionInput & { repository: MemoryEngineRepository }
): Promise<CompactionResult> => {
  const [repository, compaction] = withRepository(input);
  return repository.createLcmNodes(compaction.requesterContext, compaction);
};

export const createMemoryEngine = (repository: MemoryEngineRepository) => ({
  capturePersonalEvent: (input: PersonalEventInput) =>
    capturePersonalEvent({ ...input, repository }),
  searchMemory: (input: SearchMemoryInput) =>
    searchMemory({ ...input, repository }),
  answerMemory: (input: AnswerMemoryInput) =>
    answerMemory({ ...input, repository }),
  expandMemoryNode: (
    nodeId: string,
    requesterContext: RequesterContext,
    input: {
      searchDomain?: MemorySearchDomain;
      sessionId?: string;
      projectId?: string;
      recentDays?: number;
      sourceAfter?: string;
      sourceBefore?: string;
    } = {}
  ) => expandMemoryNode(nodeId, { ...requesterContext, ...input, repository }),
  scheduleCompaction: (input: ScheduleCompactionInput) =>
    scheduleCompaction({ ...input, repository })
});

export const estimateTokens = (
  text: string,
  options: TokenCountOptions = {}
): number => countTokensForModel(text, options).tokens;

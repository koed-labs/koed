import { createHash } from "node:crypto";
import type { StructuredLcmSummary } from "@koed-labs/core";

export interface Access {
  scopeId: string;
  personal: boolean;
  permitted: boolean;
  captureAllowed: boolean;
  retained: boolean;
  deleted: boolean;
}

export interface SampleSession {
  id: string;
  projectIds: readonly string[];
  startedAt: string;
  lastActivityAt: string;
  access: Access;
}

export interface SourceEvent {
  id: string;
  sessionId: string;
  occurredAt: string;
  access: Access;
  kind:
    | "user_turn"
    | "agent_turn"
    | "tool_output"
    | "approval_activity"
    | "injected_context"
    | "hidden_reasoning";
  logicalSubmissionId?: string;
  text: string;
}

export interface EmbeddingContract {
  provider: string;
  model: string;
  revision: string;
  dimensions: number;
}

export interface Embedding {
  contract: EmbeddingContract;
  values: readonly number[];
}

export interface PromptObservation {
  sourceId: string;
  representation:
    | {
        kind: "complete";
        text: string;
        tokenCount?: number;
        wholeTurnEmbedding?: Embedding;
      }
    | {
        kind: "projection_chunk";
        index: number;
        count: number;
        chunkEmbedding?: Embedding;
      };
}

export interface SummaryNode {
  id: string;
  sessionId: string;
  occurredAt: string;
  access: Access;
  kind: "leaf" | "rollup";
  status: "completed" | "placeholder" | "partial" | "invalidated";
  currentRevision: string;
  sourceIds: readonly string[];
  summary?: StructuredLcmSummary;
  embeddings: readonly { revision: string; embedding: Embedding }[];
}

export interface RecommendationSample {
  scope: {
    id: string;
    projectIds: readonly string[];
    from: string;
    until: string;
  };
  contracts: { prompt: EmbeddingContract; leaf: EmbeddingContract };
  sessions: readonly SampleSession[];
  sources: readonly SourceEvent[];
  prompts: readonly PromptObservation[];
  nodes: readonly SummaryNode[];
}

export const fingerprintVersion = "sha256-nfc-lf-trim-v1";

export function normalizePrompt(text: string): string {
  return text.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export function fingerprint(normalizedText: string): string {
  return createHash("sha256").update(normalizedText).digest("hex");
}

export function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

export function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function groupBy<T>(
  items: Iterable<T>,
  getKey: (item: T) => string
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = getKey(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function indexById<T extends { id: string }>(
  items: readonly T[]
): Map<string, T> {
  const indexed = new Map(items.map((item) => [item.id, item]));
  if (indexed.size !== items.length)
    throw new Error("Duplicate sample identity");
  return indexed;
}

function permitted(access: Access, scopeId: string): boolean {
  return (
    access.scopeId === scopeId &&
    access.personal &&
    access.permitted &&
    access.captureAllowed &&
    access.retained &&
    !access.deleted
  );
}

function normalizedVector(
  embedding: Embedding,
  expected: EmbeddingContract
): number[] | undefined {
  const { contract, values } = embedding;
  if (
    contract.provider !== expected.provider ||
    contract.model !== expected.model ||
    contract.revision !== expected.revision ||
    contract.dimensions !== expected.dimensions ||
    values.length !== expected.dimensions ||
    !values.every(Number.isFinite)
  ) {
    return undefined;
  }
  const norm = Math.hypot(...values);
  return norm > 0 && Number.isFinite(norm)
    ? values.map((value) => value / norm)
    : undefined;
}

export const exclusionReasons = [
  "session_scope",
  "session_outside_window",
  "source_scope_or_access",
  "source_outside_window",
  "source_kind",
  "prompt_source_unavailable_or_ineligible",
  "prompt_missing_logical_identity",
  "prompt_redundant_observation",
  "prompt_incomplete_submission",
  "prompt_conflicting_submission",
  "prompt_embedding_missing",
  "prompt_embedding_incompatible",
  "node_scope_or_access",
  "node_outside_window",
  "node_rollup",
  "node_incomplete_or_invalid",
  "node_unresolved_source",
  "node_embedding_stale",
  "node_embedding_incompatible",
  "node_no_current_embedding",
  "node_no_action_evidence"
] as const;

export type Exclusions = Record<(typeof exclusionReasons)[number], number>;

export interface Submission {
  id: string;
  sessionId: string;
  occurredAt: string;
  sourceId: string;
  text: string;
  fingerprint: string;
  tokenCount: number;
  estimatedTokens: boolean;
  vector: readonly number[] | undefined;
}

export interface EmbeddedLeaf {
  id: string;
  sessionId: string;
  sources: SourceEvent[];
  anchors: readonly string[];
  revision: string;
  vectors: number[][];
}

export function prepareSample(sample: RecommendationSample) {
  const exclusions = Object.fromEntries(
    exclusionReasons.map((reason) => [reason, 0])
  ) as Exclusions;
  const from = Date.parse(sample.scope.from);
  const until = Date.parse(sample.scope.until);
  if (!(from < until)) throw new Error("Invalid sample window");
  const withinWindow = (timestamp: string) => {
    const time = Date.parse(timestamp);
    return from <= time && time < until;
  };
  const scopeProjects = new Set(sample.scope.projectIds);
  const sessions = indexById(sample.sessions);
  const sources = indexById(sample.sources);
  const nodes = indexById(sample.nodes);
  for (const [id, session] of sessions) {
    const projectIds = sortedUnique(
      session.projectIds.filter((project) => scopeProjects.has(project))
    );
    if (!permitted(session.access, sample.scope.id) || !projectIds.length) {
      sessions.delete(id);
      exclusions.session_scope++;
    } else if (
      !(
        Date.parse(session.startedAt) < until &&
        Date.parse(session.lastActivityAt) >= from &&
        Date.parse(session.startedAt) <= Date.parse(session.lastActivityAt)
      )
    ) {
      sessions.delete(id);
      exclusions.session_outside_window++;
    } else {
      sessions.set(id, { ...session, projectIds });
    }
  }
  for (const [id, source] of sources) {
    if (
      !sessions.has(source.sessionId) ||
      !permitted(source.access, sample.scope.id)
    ) {
      exclusions.source_scope_or_access++;
    } else if (!withinWindow(source.occurredAt)) {
      exclusions.source_outside_window++;
    } else if (
      ["user_turn", "agent_turn", "tool_output"].includes(source.kind)
    ) {
      continue;
    } else {
      exclusions.source_kind++;
    }
    sources.delete(id);
  }

  const observations = sample.prompts.flatMap(
    ({ sourceId, representation }) => {
      const source = sources.get(sourceId);
      if (source?.kind !== "user_turn") {
        exclusions.prompt_source_unavailable_or_ineligible++;
        return [];
      }
      if (!source.logicalSubmissionId) {
        exclusions.prompt_missing_logical_identity++;
        return [];
      }
      return [
        { source, representation, logicalId: source.logicalSubmissionId }
      ];
    }
  );

  const submissions: Submission[] = [];
  for (const [id, group] of groupBy(observations, (item) => item.logicalId)) {
    exclusions.prompt_redundant_observation += group.length - 1;
    const complete = group.flatMap(({ source, representation }) => {
      if (representation.kind !== "complete") return [];
      const text = normalizePrompt(representation.text);
      if (!text) return [];
      const embedding = representation.wholeTurnEmbedding;
      const vector =
        embedding && normalizedVector(embedding, sample.contracts.prompt);
      if (embedding && !vector) exclusions.prompt_embedding_incompatible++;
      return [{ source, representation, text, vector }];
    });
    if (complete.length === 0) {
      exclusions.prompt_incomplete_submission++;
      continue;
    }
    const first = complete[0]!;
    if (
      group.some(({ source }) => source.sessionId !== first.source.sessionId) ||
      complete.some(({ text }) => text !== first.text)
    ) {
      exclusions.prompt_conflicting_submission++;
      continue;
    }
    const vectors = sortedUnique(
      complete.flatMap(({ vector }) => (vector ? [JSON.stringify(vector)] : []))
    );
    if (vectors.length > 1) exclusions.prompt_embedding_incompatible++;
    const representative = complete.sort(
      (left, right) =>
        Date.parse(left.source.occurredAt) -
          Date.parse(right.source.occurredAt) ||
        compareIds(left.source.id, right.source.id) ||
        (left.representation.tokenCount ?? Infinity) -
          (right.representation.tokenCount ?? Infinity)
    )[0]!;
    const vector =
      vectors.length === 1
        ? complete.find((entry) => entry.vector)?.vector
        : undefined;
    if (
      !vector &&
      complete.every((entry) => !entry.representation.wholeTurnEmbedding)
    )
      exclusions.prompt_embedding_missing++;
    const { source, text, representation } = representative;
    const observedTokens = representation.tokenCount;
    const estimatedTokens =
      observedTokens === undefined ||
      !Number.isInteger(observedTokens) ||
      observedTokens < 1;
    submissions.push({
      id,
      sessionId: source.sessionId,
      occurredAt: new Date(source.occurredAt).toISOString(),
      sourceId: source.id,
      text,
      fingerprint: fingerprint(text),
      tokenCount: estimatedTokens ? Math.ceil(text.length / 4) : observedTokens,
      estimatedTokens,
      vector
    });
  }

  const leaves: EmbeddedLeaf[] = [];
  for (const node of nodes.values()) {
    if (
      !sessions.has(node.sessionId) ||
      !permitted(node.access, sample.scope.id)
    ) {
      exclusions.node_scope_or_access++;
    } else if (!withinWindow(node.occurredAt)) {
      exclusions.node_outside_window++;
    } else if (node.kind !== "leaf") {
      exclusions.node_rollup++;
    } else if (
      node.status !== "completed" ||
      !node.summary ||
      !node.currentRevision
    ) {
      exclusions.node_incomplete_or_invalid++;
    } else {
      const linked = sortedUnique(node.sourceIds).flatMap((id) => {
        const source = sources.get(id);
        return source?.sessionId === node.sessionId ? [source] : [];
      });
      if (!linked.length || linked.length !== new Set(node.sourceIds).size) {
        exclusions.node_unresolved_source++;
        continue;
      }
      const vectors = node.embeddings.flatMap(({ revision, embedding }) => {
        if (revision !== node.currentRevision) {
          exclusions.node_embedding_stale++;
          return [];
        }
        const vector = normalizedVector(embedding, sample.contracts.leaf);
        if (!vector) exclusions.node_embedding_incompatible++;
        return vector ? [vector] : [];
      });
      if (!vectors.length) {
        exclusions.node_no_current_embedding++;
        continue;
      }
      leaves.push({
        id: node.id,
        sessionId: node.sessionId,
        sources: linked,
        anchors: node.summary.lexical_anchors,
        revision: node.currentRevision,
        vectors
      });
    }
  }

  return {
    sample,
    sessions,
    sources,
    submissions: indexById(submissions),
    leaves,
    exclusions
  };
}

export type PreparedSample = ReturnType<typeof prepareSample>;

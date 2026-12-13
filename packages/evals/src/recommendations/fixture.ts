import type {
  Access,
  EmbeddingContract,
  RecommendationSample,
  SourceEvent,
  SummaryNode
} from "./input.js";

const scope = {
  id: "fixture-owner",
  projectIds: ["fixture-slate", "fixture-linden"],
  from: "2026-09-01T00:00:00.000Z",
  until: "2026-11-30T00:00:00.000Z"
};
const access: Access = {
  scopeId: scope.id,
  personal: true,
  permitted: true,
  captureAllowed: true,
  retained: true,
  deleted: false
};
const contract: EmbeddingContract = {
  provider: "fixture",
  model: "fixed-vectors",
  revision: "1",
  dimensions: 5
};
const contracts = { prompt: contract, leaf: { ...contract, revision: "2" } };

const history = [
  { prompt: "Prepare the release notes for the next version." },
  {
    prompt: "Please prepare a PR with a summary and test plan.",
    vector: [1, 0.03, 0, 0, 0],
    leaf: {
      description:
        "The User requested preparation of a pull request with testing details.",
      anchor: "prepare a PR with a summary and test plan",
      vector: [1, 0.02, 0, 0, 0]
    }
  },
  {
    prompt: "Why did the clean install stop during setup?",
    vector: [0, 0, 1, 0, 0],
    extra: "The clean install failed because migrations ran out of order.",
    leaf: {
      description: "Migration ordering blocked a clean install.",
      anchor: "migrations ran out of order",
      vector: [0.01, 1, 0, 0, 0]
    }
  },
  { prompt: "Prepare the release notes for the next version." },
  {
    prompt: "Draft the pull request and include the test plan and summary.",
    vector: [1, 0, 0.04, 0, 0],
    leaf: {
      description:
        "The User asked for a pull request draft with verification steps.",
      anchor: "Draft the pull request and include the test plan and summary",
      vector: [1, 0, 0.04, 0, 0]
    }
  },
  {
    prompt: "Find what tipped the staging build into a retry loop.",
    vector: [0, 0, 0, 1, 0],
    extra: "Staging retried after migrations were applied out of order.",
    leaf: {
      description: "Out-of-order migrations caused staging to retry.",
      anchor: "migrations were applied out of order",
      vector: [0, 1, 0.02, 0, 0]
    }
  },
  { prompt: "Prepare the release notes for the next version." },
  {
    prompt:
      "Put together a PR covering the change summary and verification steps.",
    vector: [1, 0, 0, 0.04, 0],
    leaf: {
      description:
        "The User asked to assemble a pull request with a summary and test steps.",
      anchor:
        "Put together a PR covering the change summary and verification steps",
      vector: [1, 0, 0, 0.03, 0]
    }
  },
  {
    prompt: "Check what went wrong after the branches were joined.",
    vector: [0, 0, 0, 0, 1],
    extra: "After the merge, migrations were executed out of order.",
    leaf: {
      description: "The branch merge caused a migration ordering error.",
      anchor: "migrations were executed out of order",
      vector: [0, 1, 0, 0.04, 0]
    }
  }
];

export function recommendationFixture(): RecommendationSample {
  const fixture: {
    sessions: RecommendationSample["sessions"][number][];
    prompts: RecommendationSample["prompts"][number][];
    sources: SourceEvent[];
    nodes: SummaryNode[];
  } = { sessions: [], prompts: [], sources: [], nodes: [] };

  for (const [index, item] of history.entries()) {
    const sessionId = `conversation-${100 + index}`;
    const occurredAt = new Date(Date.UTC(2026, 9, 1 + index * 3)).toISOString();
    fixture.sessions.push({
      id: sessionId,
      projectIds: [scope.projectIds[index % scope.projectIds.length]!],
      startedAt: occurredAt,
      lastActivityAt: occurredAt,
      access
    });
    const sourceId = `event-${300 + index * 2}`;
    fixture.sources.push({
      id: sourceId,
      sessionId,
      occurredAt,
      access,
      kind: "user_turn",
      logicalSubmissionId: `input-${700 + index}`,
      text: item.prompt
    });
    fixture.prompts.push({
      sourceId,
      representation: {
        kind: "complete",
        text: item.prompt,
        wholeTurnEmbedding: item.vector
          ? { contract: contracts.prompt, values: item.vector }
          : undefined
      }
    });
    let evidenceId = sourceId;
    if (item.extra) {
      evidenceId = `event-${301 + index * 2}`;
      fixture.sources.push({
        id: evidenceId,
        sessionId,
        occurredAt,
        access,
        kind: "agent_turn",
        text: item.extra
      });
    }
    if (item.leaf) {
      const revision = `revision-${500 + index}`;
      fixture.nodes.push({
        id: `node-${400 + index}`,
        sessionId,
        occurredAt,
        access,
        kind: "leaf",
        status: "completed",
        currentRevision: revision,
        sourceIds: item.extra ? [sourceId, evidenceId] : [sourceId],
        summary: {
          schema_version: "lcm-semantic-summary-v1",
          title: "Session summary",
          summary_text: item.leaf.description,
          lexical_anchors: [item.leaf.anchor]
        },
        embeddings: [
          {
            revision,
            embedding: { contract: contracts.leaf, values: item.leaf.vector }
          }
        ]
      });
    }
  }

  return { scope, contracts, ...fixture };
}

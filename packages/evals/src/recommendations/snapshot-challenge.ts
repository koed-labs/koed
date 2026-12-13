import { discoverRecommendations } from "./discovery.js";
import { recommendationFixture } from "./fixture.js";
import type { RecommendationSample, SourceEvent } from "./input.js";

type Scenario = { prompt: string; evidence?: string; anchors?: string[] };

const cases: Record<string, readonly Scenario[]> = {
  createVersusReview: [
    { prompt: "Create a pull request for our change." },
    { prompt: "Open the PR on this branch." },
    { prompt: "Submit the pull request for this change." },
    { prompt: "Review the PR from this branch." },
    { prompt: "Inspect the pull request and diff." },
    { prompt: "Check the pull request for omissions." }
  ],
  contradictoryInstructions: [
    { prompt: "Publish the release notes for the next version." },
    { prompt: "Please publish the release notes from this branch." },
    { prompt: "Do not publish the release notes." },
    { prompt: "Never publish the release notes for this repo." },
    { prompt: "Publish the release notes only if the release builds." }
  ],
  unrelatedIssuesWithOneTopic: [
    {
      prompt: "Investigate this job.",
      evidence: "The migration installer timed out.",
      anchors: ["migration installer timed out"]
    },
    {
      prompt: "Check this job.",
      evidence: "The migration validation failed.",
      anchors: ["migration validation failed"]
    },
    {
      prompt: "Inspect this job.",
      evidence: "The migration cleanup stalled.",
      anchors: ["migration cleanup stalled"]
    }
  ],
  repeatedLogWithoutProblem: [
    {
      prompt: "Investigate this job.",
      evidence: "INFO migration worker started",
      anchors: ["migration worker started"]
    },
    {
      prompt: "Check this job.",
      evidence: "INFO migration worker started",
      anchors: ["migration worker started"]
    },
    {
      prompt: "Inspect this job.",
      evidence: "INFO migration worker started",
      anchors: ["migration worker started"]
    }
  ],
  multiTopicLeaves: [
    {
      prompt: "Investigate this job.",
      evidence: "The migration installer timed out. The PR bot failed.",
      anchors: ["migration installer timed out", "PR bot failed"]
    },
    {
      prompt: "Check this job.",
      evidence: "The migration installer timed out. The lint server crashed.",
      anchors: ["migration installer timed out", "lint server crashed"]
    },
    {
      prompt: "Inspect this job.",
      evidence:
        "The migration installer timed out. The release pipeline stalled.",
      anchors: ["migration installer timed out", "release pipeline stalled"]
    }
  ]
};

export function recommendationChallenge() {
  const fixture = recommendationFixture();
  return Object.fromEntries(
    Object.entries(cases).map(([name, history]) => {
      const vector = [1, 0, 0, 0, 0];
      const sample: RecommendationSample = {
        ...fixture,
        sessions: fixture.sessions.slice(0, history.length),
        sources: [],
        prompts: [],
        nodes: []
      };
      const { sources, prompts, nodes } = history.reduce<{
        sources: SourceEvent[];
        prompts: RecommendationSample["prompts"][number][];
        nodes: RecommendationSample["nodes"][number][];
      }>(
        (parts, scenario, index) => {
          const session = sample.sessions[index]!;
          const event = {
            sessionId: session.id,
            occurredAt: session.startedAt,
            access: session.access
          };
          const promptId = `challenge-prompt-${index}`;
          parts.sources.push({
            ...event,
            id: promptId,
            logicalSubmissionId: `challenge-input-${index}`,
            kind: "user_turn",
            text: scenario.prompt
          });
          parts.prompts.push({
            sourceId: promptId,
            representation: {
              kind: "complete",
              text: scenario.prompt,
              wholeTurnEmbedding: {
                contract: sample.contracts.prompt,
                values: vector
              }
            }
          });
          if (scenario.evidence && scenario.anchors) {
            const sourceId = `challenge-event-${index}`;
            parts.sources.push({
              ...event,
              id: sourceId,
              kind: "agent_turn",
              text: scenario.evidence
            });
            parts.nodes.push({
              ...event,
              id: `challenge-leaf-${index}`,
              kind: "leaf",
              status: "completed",
              currentRevision: "challenge-current",
              sourceIds: [promptId, sourceId],
              summary: {
                schema_version: "lcm-semantic-summary-v1",
                title: "Synthetic challenge",
                summary_text: "Synthetic case",
                lexical_anchors: scenario.anchors
              },
              embeddings: [
                {
                  revision: "challenge-current",
                  embedding: { contract: sample.contracts.leaf, values: vector }
                }
              ]
            });
          }
          return parts;
        },
        { sources: [], prompts: [], nodes: [] }
      );
      const { runs } = discoverRecommendations({
        ...sample,
        sources,
        prompts,
        nodes
      });
      return [
        name,
        {
          A: runs.A.length,
          B: runs.B.length,
          C: runs.C.length,
          D: runs.D.length
        }
      ];
    })
  );
}

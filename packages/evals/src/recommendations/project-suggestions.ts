import {
  defaultProjectSuggestionSettings,
  hasEnoughToCompare,
  projectSuggestionDetector,
  rankProjects,
  spreadItems,
  itemMatcher,
  suggestProject,
  type AssignedConversation,
  type ComparisonItem,
  type ProjectSuggestion,
  type ProjectSuggestionSettings,
  type RankedProject
} from "@koed-labs/core/recommendations";
import { analysisBudget } from "./discovery.js";
import {
  compareIds,
  groupBy,
  prepareSample,
  type PreparedSample,
  type RecommendationSample
} from "./input.js";

export const projectSuggestionLimits = {
  requestsPerConversation: 8,
  leafVectorsPerConversation: 4,
  maxComparisons: 20_000_000,
  maxAnalysisMs: 120_000
};
export type ProjectSuggestionLimits = typeof projectSuggestionLimits;

/** Report the whole trade-off instead of one chosen threshold. */
const reportedScores = [2, 3, 4, 5, 6, 8];

interface EvaluatedConversation extends AssignedConversation {
  startedAt: number;
  lastActivityAt: number;
  directProjectIds: readonly string[];
  excludedProjectIds: readonly string[];
}

// An existing vector cannot have a path or name removed from it. The stricter
// view leaves out whole items whose text can reveal where the work happened.
const locationText =
  /(?:^|[\s"'`(=])(?:~|\.{1,2})?\/[\w.@-]+\/[\w./@-]+|[A-Za-z]:\\|\b(?:https?|ssh|git|file):\/\/|\bgit@|\b[\w.-]+\.(?:com|org|io|dev|ai)\/[\w.-]+/;

function conversations(
  prepared: PreparedSample,
  limits: ProjectSuggestionLimits,
  view: "all_items" | "without_location_or_copies"
) {
  const submissions = [...prepared.submissions.values()].sort(
    (a, b) =>
      Date.parse(a.occurredAt) - Date.parse(b.occurredAt) ||
      compareIds(a.id, b.id)
  );
  const strict = view === "without_location_or_copies";
  const copied = new Set(
    [...groupBy(submissions, ({ fingerprint }) => fingerprint)]
      .filter(
        ([, group]) => new Set(group.map(({ sessionId }) => sessionId)).size > 1
      )
      .map(([fingerprint]) => fingerprint)
  );
  const skipped = {
    requestsWithoutVector: 0,
    requestsOverLimit: 0,
    leafVectorsOverLimit: 0,
    itemsWithLocationText: 0,
    copiedRequests: 0
  };
  const bySession = groupBy(submissions, ({ sessionId }) => sessionId);
  const leavesBySession = groupBy(
    prepared.leaves,
    ({ sessionId }) => sessionId
  );
  const result: EvaluatedConversation[] = [];
  for (const [id, session] of prepared.sessions) {
    const requests: ComparisonItem[] = [];
    for (const { text, vector, fingerprint } of bySession.get(id) ?? []) {
      if (!vector) skipped.requestsWithoutVector++;
      else if (strict && locationText.test(text))
        skipped.itemsWithLocationText++;
      else if (strict && copied.has(fingerprint)) skipped.copiedRequests++;
      else requests.push({ kind: "request", vector });
    }
    const leaves: ComparisonItem[] = [];
    for (const leaf of leavesBySession.get(id) ?? []) {
      const summary = prepared.leafText.get(leaf.id) ?? "";
      if (strict && locationText.test(summary)) skipped.itemsWithLocationText++;
      else
        leaves.push(
          ...leaf.vectors.map((vector) => ({ kind: "leaf" as const, vector }))
        );
    }
    const keptRequests = spreadItems(requests, limits.requestsPerConversation);
    const keptLeaves = spreadItems(leaves, limits.leafVectorsPerConversation);
    skipped.requestsOverLimit += requests.length - keptRequests.length;
    skipped.leafVectorsOverLimit += leaves.length - keptLeaves.length;
    result.push({
      id,
      items: [...keptRequests, ...keptLeaves],
      projectIds: session.projectIds,
      directProjectIds: session.directProjectIds ?? [],
      excludedProjectIds: session.excludedProjectIds ?? [],
      startedAt: Date.parse(session.startedAt),
      lastActivityAt: Date.parse(session.lastActivityAt)
    });
  }
  return {
    conversations: result.sort(
      (a, b) => a.startedAt - b.startedAt || compareIds(a.id, b.id)
    ),
    skipped
  };
}

/** 95% Wilson interval. A small sample must look uncertain. */
export function proportion(correct: number, total: number) {
  if (!total) return { correct, total, rate: null, interval95: null };
  const z = 1.96;
  const rate = correct / total;
  const scale = 1 + (z * z) / total;
  const centre = (rate + (z * z) / (2 * total)) / scale;
  const spreadBy =
    (z / scale) *
    Math.sqrt((rate * (1 - rate)) / total + (z * z) / (4 * total * total));
  return {
    correct,
    total,
    rate,
    interval95: [
      Math.max(0, centre - spreadBy),
      Math.min(1, centre + spreadBy)
    ] as const
  };
}

interface Hidden {
  conversation: EvaluatedConversation;
  ranking: RankedProject[] | undefined;
  largest: string | undefined;
}

function score(
  hidden: readonly Hidden[],
  settings: ProjectSuggestionSettings,
  minimumScore: number
) {
  let suggested = 0;
  let correct = 0;
  let ties = 0;
  let tiesWithAnswer = 0;
  for (const { conversation, ranking } of hidden) {
    if (!ranking) continue;
    const answer = suggestProject(ranking, [], { ...settings, minimumScore });
    if (answer.kind === "suggest") {
      suggested++;
      if (conversation.projectIds.includes(answer.project.projectId)) correct++;
    } else if (answer.kind === "tie") {
      ties++;
      if (
        answer.projects.some(({ projectId }) =>
          conversation.projectIds.includes(projectId)
        )
      )
        tiesWithAnswer++;
    }
  }
  return {
    minimumScore,
    correctWhenSuggested: proportion(correct, suggested),
    ties: { shown: ties, containingAnswer: tiesWithAnswer },
    silent: hidden.length - suggested - ties
  };
}

export function evaluateProjectSuggestions(
  sample: RecommendationSample,
  settings: ProjectSuggestionSettings = defaultProjectSuggestionSettings,
  limits: ProjectSuggestionLimits = projectSuggestionLimits
) {
  const prepared = prepareSample(sample, { includeUnassigned: true });
  const budget = analysisBudget(limits);
  let compared = 0;
  const views = (["all_items", "without_location_or_copies"] as const).map(
    (view) => {
      const { conversations: all, skipped } = conversations(
        prepared,
        limits,
        view
      );
      const match = itemMatcher(all, (count) => {
        compared += count;
        budget.charge(count);
      });
      const assigned = all.filter(({ projectIds }) => projectIds.length);
      const hidden = assigned.map((conversation): Hidden => {
        budget.checkpoint();
        // Later work can quote or continue this Conversation.
        const earlier = assigned.filter(
          ({ lastActivityAt }) => lastActivityAt < conversation.startedAt
        );
        const sizes = groupBy(
          earlier.flatMap(({ projectIds }) => projectIds),
          (id) => id
        );
        return {
          conversation,
          ranking: hasEnoughToCompare(conversation)
            ? rankProjects(conversation, earlier, match, settings)
            : undefined,
          largest: [...sizes].sort(
            (a, b) => b[1].length - a[1].length || compareIds(a[0], b[0])
          )[0]?.[0]
        };
      });
      const groups = {
        all: hidden,
        addedDirectly: hidden.filter(
          ({ conversation }) => conversation.directProjectIds.length
        ),
        matchedByRule: hidden.filter(
          ({ conversation }) => !conversation.directProjectIds.length
        )
      };
      const unassigned = all.filter(({ projectIds }) => !projectIds.length);
      const outcomes: Record<string, number> = {};
      const suggestions: {
        conversationId: string;
        suggestion: ProjectSuggestion;
      }[] = [];
      for (const conversation of unassigned) {
        budget.checkpoint();
        const suggestion: ProjectSuggestion = hasEnoughToCompare(conversation)
          ? suggestProject(
              rankProjects(conversation, assigned, match, settings),
              conversation.excludedProjectIds,
              settings
            )
          : { kind: "none", reason: "too_little_to_compare" };
        const outcome =
          suggestion.kind === "none" ? suggestion.reason : suggestion.kind;
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        suggestions.push({ conversationId: conversation.id, suggestion });
      }
      return {
        view,
        suggestions,
        report: {
          skipped,
          hiddenMemberships: Object.fromEntries(
            Object.entries(groups).map(([name, group]) => [
              name,
              {
                conversations: group.length,
                tooLittleToCompare: group.filter(({ ranking }) => !ranking)
                  .length,
                alwaysLargestProject: proportion(
                  group.filter(
                    ({ conversation, largest }) =>
                      largest && conversation.projectIds.includes(largest)
                  ).length,
                  group.filter(({ largest }) => largest).length
                ),
                byMinimumScore: reportedScores.map((minimumScore) =>
                  score(group, settings, minimumScore)
                )
              }
            ])
          ),
          unassigned: { conversations: unassigned.length, outcomes }
        }
      };
    }
  );
  return {
    /** Conversation and Project identifiers. Keep these out of the report. */
    suggestions: views.map(({ view, suggestions }) => ({ view, suggestions })),
    report: {
      kind: "koed-project-suggestions-offline-v1",
      detector: projectSuggestionDetector,
      settings,
      limits,
      projects: sample.scope.projectIds.length,
      comparisons: compared,
      exclusions: prepared.exclusions,
      views: Object.fromEntries(
        views.map(({ view, report }) => [view, report])
      ),
      limitations: [
        "Hidden memberships are easier than genuinely unassigned Conversations. They cannot pass the accuracy gate alone.",
        "Choosing a minimum score from this table and reporting its accuracy on the same history overstates it.",
        "Unassigned outcomes have no known answer. They show how often the detector would speak, not whether it is right.",
        "Folder and Git Anchor hints depend on the device and are not applied here."
      ]
    }
  };
}

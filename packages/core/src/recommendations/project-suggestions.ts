import type { DetectorContract } from "./detector.js";
import { compareIds } from "./identity.js";
import type {
  ComparableConversation,
  ComparisonItem,
  ItemMatch
} from "./nearest.js";

export const projectSuggestionDetector: DetectorContract = {
  id: "project-suggestions",
  detectorVersion: 1,
  comparisonVersion: 1,
  qualificationVersion: 1,
  reads: ["user_request", "leaf_summary"],
  scope: "unassigned_conversations",
  review: false
};

export interface AssignedConversation extends ComparableConversation {
  projectIds: readonly string[];
}

/** Provisional. Choose these on development history, then freeze them. */
export const defaultProjectSuggestionSettings = {
  /** Conversations averaged per Project for each request or Leaf. */
  neighbours: 3,
  /** Different Conversations that must support a suggested Project. */
  minimumSupport: 3,
  /** How far the Conversation must stand out for a Project, in standard
   * deviations of the Conversations known not to belong to it. */
  minimumScore: 4,
  /** How far the best Project must lead the next one, on the same scale. */
  minimumLead: 1,
  /** How far the Conversation must be from typical outsiders, at 0, towards
   * typical members, at 1. Standing out is not the same as belonging. */
  minimumResemblance: 0.5,
  /** Conversations sampled across Projects to measure that spread. */
  comparisonConversations: 64,
  /** Fewer outsiders than this cannot establish the spread. */
  minimumOutsiders: 8,
  /** Fewer members than this cannot show what a typical member looks like. */
  minimumMembers: 3
};

export type ProjectSuggestionSettings = typeof defaultProjectSuggestionSettings;

export interface RankedProject {
  projectId: string;
  score: number;
  resemblance: number;
  /** Supporting Conversations, closest first. */
  supports: string[];
}

export type ProjectSuggestion =
  | { kind: "suggest"; project: RankedProject }
  | { kind: "tie"; projects: [RankedProject, RankedProject] }
  | {
      kind: "none";
      reason:
        | "too_little_to_compare"
        | "no_clear_match"
        | "too_few_supporting_conversations"
        | "project_excluded";
    };

/** One short request says little. A Leaf already summarises several turns. */
export function hasEnoughToCompare({ items }: ComparableConversation) {
  return (
    items.some(({ kind }) => kind === "leaf") ||
    items.filter(({ kind }) => kind === "request").length >= 2
  );
}

const mean = (values: readonly number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/** Keep the first and last items and spread the rest evenly between them. */
export function spreadItems<T>(items: readonly T[], limit: number): T[] {
  if (items.length <= limit) return [...items];
  if (limit < 2) return items.slice(0, limit);
  return Array.from(
    { length: limit },
    (_, at) => items[Math.round((at * (items.length - 1)) / (limit - 1))]!
  );
}

/** Take one Conversation per Project in turn. Otherwise a large Project fills
 * the sample and leaves no outsiders to compare itself with. */
function interleaved(members: ReadonlyMap<string, AssignedConversation[]>) {
  const order = new Set<AssignedConversation>();
  const depth = Math.max(
    0,
    ...[...members.values()].map(({ length }) => length)
  );
  for (let at = 0; at < depth; at++)
    for (const own of members.values()) {
      const conversation = own[at];
      if (conversation) order.add(conversation);
    }
  return [...order];
}

/** How much closer the items are to each Project than to Projects in general.
 * A request that suits every Project, such as "run the tests", adds nothing. */
function affinities(
  items: readonly ComparisonItem[],
  pool: readonly AssignedConversation[],
  match: ItemMatch,
  neighbours: number,
  except?: AssignedConversation
) {
  const totals = new Map<string, { sum: number; count: number }>();
  for (const item of items) {
    const closest = new Map<string, number[]>();
    for (const candidate of pool) {
      if (candidate === except) continue;
      const similarity = match(item, candidate);
      if (similarity === undefined) continue;
      for (const projectId of candidate.projectIds) {
        const best = closest.get(projectId);
        if (!best) closest.set(projectId, [similarity]);
        else if (best.length < neighbours) best.push(similarity);
        else {
          let lowest = 0;
          for (let i = 1; i < best.length; i++)
            if (best[i]! < best[lowest]!) lowest = i;
          if (similarity > best[lowest]!) best[lowest] = similarity;
        }
      }
    }
    const levels = [...closest].map(
      ([projectId, best]) => [projectId, mean(best)] as const
    );
    if (levels.length < 2) continue;
    const usual = mean(levels.map(([, level]) => level));
    for (const [projectId, level] of levels) {
      const total = totals.get(projectId) ?? { sum: 0, count: 0 };
      total.sum += level - usual;
      total.count++;
      totals.set(projectId, total);
    }
  }
  return new Map(
    [...totals].map(([projectId, { sum, count }]) => [projectId, sum / count])
  );
}

/**
 * Compare one Conversation with the Conversations already in each Project.
 *
 * Models differ in how far apart they place text, and a large or varied Project
 * contains a fairly close match for almost anything. Raw similarity therefore
 * says little. Score each Project by how far this Conversation stands out
 * compared with Conversations known not to belong there.
 */
export function rankProjects(
  conversation: ComparableConversation,
  assigned: readonly AssignedConversation[],
  match: ItemMatch,
  settings: ProjectSuggestionSettings = defaultProjectSuggestionSettings
): RankedProject[] {
  const pool = assigned
    .filter(({ id }) => id !== conversation.id)
    .sort((a, b) => compareIds(a.id, b.id));
  const members = new Map<string, AssignedConversation[]>();
  for (const candidate of pool)
    for (const projectId of candidate.projectIds) {
      const known = members.get(projectId) ?? [];
      known.push(candidate);
      members.set(projectId, known);
    }
  const own = affinities(conversation.items, pool, match, settings.neighbours);
  if (!own.size) return [];

  // An average over few items varies more. Compare with equally short samples.
  const counts = new Map<ComparisonItem["kind"], number>();
  for (const { kind } of conversation.items)
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const outsiders = new Map<string, number[]>();
  const insiders = new Map<string, number[]>();
  // Every Project needs members in the sample, however many Projects there are.
  const sampleSize = Math.max(
    settings.comparisonConversations,
    members.size * (settings.minimumMembers + 1)
  );
  for (const sample of interleaved(members).slice(0, sampleSize)) {
    const items = [...counts].flatMap(([kind, count]) =>
      spreadItems(
        sample.items.filter((item) => item.kind === kind),
        count
      )
    );
    for (const [projectId, value] of affinities(
      items,
      pool,
      match,
      settings.neighbours,
      sample
    )) {
      const group = sample.projectIds.includes(projectId)
        ? insiders
        : outsiders;
      const values = group.get(projectId) ?? [];
      values.push(value);
      group.set(projectId, values);
    }
  }

  const closeness = new Map(
    pool.flatMap((candidate) => {
      const values = conversation.items.flatMap(
        (item) => match(item, candidate) ?? []
      );
      return values.length ? [[candidate, mean(values)] as const] : [];
    })
  );
  const supporting = (projectId: string) => {
    const others = [...closeness]
      .filter(([{ projectIds }]) => !projectIds.includes(projectId))
      .map(([, value]) => value)
      .sort((a, b) => a - b);
    const bar = others[Math.floor((others.length - 1) * 0.95)] ?? Infinity;
    return members
      .get(projectId)!
      .flatMap((candidate) => {
        const value = closeness.get(candidate);
        return value !== undefined && value > bar
          ? [{ id: candidate.id, value }]
          : [];
      })
      .sort((a, b) => b.value - a.value || compareIds(a.id, b.id))
      .map(({ id }) => id);
  };

  return [...own]
    .flatMap(([projectId, value]) => {
      const values = outsiders.get(projectId) ?? [];
      const typical = insiders.get(projectId) ?? [];
      if (
        values.length < settings.minimumOutsiders ||
        typical.length < settings.minimumMembers
      )
        return [];
      const usual = mean(values);
      const spread = Math.sqrt(
        values.reduce((sum, other) => sum + (other - usual) ** 2, 0) /
          (values.length - 1)
      );
      const gap = mean(typical) - usual;
      return spread > 0 && gap > 0
        ? [
            {
              projectId,
              score: (value - usual) / spread,
              resemblance: (value - usual) / gap
            }
          ]
        : [];
    })
    .sort((a, b) => b.score - a.score || compareIds(a.projectId, b.projectId))
    .map((project) => ({
      ...project,
      supports: supporting(project.projectId)
    }));
}

/** Say nothing unless a Project clearly stands out. Offer two when both do and
 * neither leads. */
export function suggestProject(
  projects: readonly RankedProject[],
  excludedProjectIds: readonly string[],
  settings: Pick<
    ProjectSuggestionSettings,
    "minimumScore" | "minimumLead" | "minimumSupport" | "minimumResemblance"
  >
): ProjectSuggestion {
  const [first, second] = projects;
  if (!first) return { kind: "none", reason: "too_little_to_compare" };
  const qualifies = ({ score, resemblance }: RankedProject) =>
    score >= settings.minimumScore &&
    resemblance >= settings.minimumResemblance;
  if (!qualifies(first)) return { kind: "none", reason: "no_clear_match" };
  const close =
    second && first.score - second.score < settings.minimumLead
      ? second
      : undefined;
  const shown = close ? [first, close] : [first];
  // An excluded Project still competes. The runner-up is not a better answer.
  if (shown.some(({ projectId }) => excludedProjectIds.includes(projectId)))
    return { kind: "none", reason: "project_excluded" };
  if (close && !qualifies(close))
    return { kind: "none", reason: "no_clear_match" };
  if (shown.some(({ supports }) => supports.length < settings.minimumSupport))
    return { kind: "none", reason: "too_few_supporting_conversations" };
  return close
    ? { kind: "tie", projects: [first, close] }
    : { kind: "suggest", project: first };
}

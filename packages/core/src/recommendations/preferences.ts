import { requestAction } from "./evidence.js";
import { compareIds, groupBy, normalizePrompt } from "./identity.js";

export const preferenceDetectorVersion = "constrained-request-v1";
export const preferenceLimits = {
  conversations: 4,
  dates: 3,
  wordings: 3,
  slots: 10,
  maxPostings: 50_000
} as const;

export type PreferenceDigest = (domain: string, ...parts: string[]) => string;

// No reversible text, paths, Project IDs or source identities in postings.
export interface PreferencePosting {
  occurrence: string;
  conversation: string;
  wording: string;
  task: string;
  behavior: string;
  contrary: string[];
  scopes: string[];
  at: number;
}

const lead = /^(?:(?:please|could you|can you|would you)\s+)+/i;
const negation = /^(?:never|do not|don['’]t)\s+/i;
const modifier =
  /(?:\s+(?:using|with|without|only|unless|when|if|except|before|after|during|instead of|as|in|by|for|on|to|from|into|and then|then|and|including|covering|plus)\s+|[.,;]\s+|\n+)/i;

// Prefer abstention to losing part of an instruction. Match the entire ordered
// suffix. Do not infer a default from the task alone or count copied openings
// as meaningful wording diversity.
export function preferencePosting(
  input: {
    text: string;
    logicalSessionId: string;
    logicalIdentity: string;
    projectIds: readonly string[];
    occurredAt: Date;
  },
  digest: PreferenceDigest
): PreferencePosting | undefined {
  const text = normalizePrompt(input.text)
    .replace(lead, "")
    .replace(/[.!?]+$/, "");
  if (
    !text ||
    text.length > 4096 ||
    !input.projectIds.length ||
    !input.logicalIdentity ||
    !input.logicalSessionId ||
    !Number.isFinite(input.occurredAt.getTime())
  )
    return;
  const negative = negation.test(text);
  const positive = text.replace(negation, "");
  const boundary = positive.match(modifier);
  if (!boundary?.index) return;
  const taskText = positive.slice(0, boundary.index);
  const action = requestAction(taskText);
  if (
    !action ||
    /\b(?:avoid|stop|without|not|never|ignore|except|if|unless)\b/i.test(
      taskText
    )
  )
    return;
  const suffix = positive.slice(boundary.index).trim().replace(/\s+/g, " ");
  if (
    !/[\p{L}\p{N}]/u.test(suffix.slice(boundary[0].trim().length)) ||
    /^(?:[.,;]\s*)?(?:please|thanks?|approved|done|continue|what['’]?s next)$/i.test(
      suffix
    )
  )
    return;
  const task = digest("task", action);
  const key = (opposed: boolean, constraint = suffix) =>
    digest("intent", task, constraint, opposed ? "deny" : "allow");
  const contrary = [key(!negative)];
  // Limit counterexamples to explicit opposites with the same object.
  // An unrelated choice in a different context is not a reversal.
  const opposite = /^(with|using|without|before|after) (.+)$/i.exec(suffix);
  if (opposite && !negative) {
    const alternatives: Record<string, string[]> = {
      with: ["without"],
      using: ["without"],
      without: ["with", "using"],
      before: ["after"],
      after: ["before"]
    };
    for (const word of alternatives[opposite[1]!.toLowerCase()]!)
      contrary.push(key(false, word + " " + opposite[2]));
  }
  return {
    occurrence: digest(
      "occurrence",
      input.logicalSessionId,
      input.logicalIdentity
    ),
    conversation: digest("conversation", input.logicalSessionId),
    wording: digest("wording", text.toLowerCase().replace(/\s+/g, " ")),
    task,
    behavior: key(negative),
    contrary,
    scopes: [
      ...new Set(input.projectIds.map((id) => digest("project", id)))
    ].sort(),
    at: input.occurredAt.getTime()
  };
}

export interface PreferenceMatch {
  key: string;
  task: string;
  behavior: string;
  scope: string;
  requests: number;
  conversations: number;
  dates: number;
  wordings: number;
  latest: number;
}

// Input is the current, authorized window. A replacement removes the old
// posting, even when its successor yields no match. Never add support from
// two inconsistent versions of the same logical submission.
export function rankPreferences(
  rows: readonly PreferencePosting[],
  digest: PreferenceDigest
) {
  if (rows.length > preferenceLimits.maxPostings)
    throw new RangeError("Preference posting limit");
  const occurrences = groupBy(rows, (r) => r.occurrence);
  const unique: PreferencePosting[] = [];
  for (const copies of occurrences.values()) {
    const first = copies[0]!;
    if (
      copies.every(
        (row) =>
          row.wording === first.wording &&
          row.behavior === first.behavior &&
          row.at === first.at &&
          row.scopes.join() === first.scopes.join()
      )
    )
      unique.push(first);
  }
  const matches: PreferenceMatch[] = [];
  const groups = groupBy(unique, (row) => row.behavior);
  for (const [behavior, group] of groups) {
    const head = group[0]!;
    for (const scope of new Set(group.flatMap((row) => row.scopes))) {
      if (
        head.contrary.some((key) =>
          groups.get(key)?.some((row) => row.scopes.includes(scope))
        )
      )
        continue;
      const support = group.filter((row) => row.scopes.includes(scope));
      const conversations = new Set(support.map((row) => row.conversation))
        .size;
      const dates = new Set(
        support.map((row) => Math.floor(row.at / 86_400_000))
      ).size;
      const wordings = new Set(support.map((row) => row.wording)).size;
      if (
        conversations < preferenceLimits.conversations ||
        dates < preferenceLimits.dates ||
        wordings < preferenceLimits.wordings
      )
        continue;
      matches.push({
        key: digest("candidate", scope, behavior),
        scope,
        behavior,
        task: head.task,
        requests: support.length,
        conversations,
        dates,
        wordings,
        latest: Math.max(...support.map((row) => row.at))
      });
    }
  }
  matches.sort(
    (a, b) =>
      b.conversations - a.conversations ||
      b.dates - a.dates ||
      b.wordings - a.wordings ||
      b.latest - a.latest ||
      compareIds(a.key, b.key)
  );
  const seen = new Set<string>();
  const behaviors = new Set<string>();
  const distinct: PreferenceMatch[] = [];
  const rest: PreferenceMatch[] = [];
  for (const match of matches) {
    if (behaviors.has(match.behavior)) continue;
    behaviors.add(match.behavior);
    (seen.has(match.task) ? rest : distinct).push(match);
    seen.add(match.task);
  }
  return {
    requests: unique.length,
    conflicts: occurrences.size - unique.length,
    ranked: [...distinct, ...rest].slice(0, preferenceLimits.slots)
  };
}

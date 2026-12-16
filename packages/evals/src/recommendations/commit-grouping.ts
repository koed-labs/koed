import type { Hypothesis } from "./ambiguity.js";
import type { ReviewExample } from "./incremental.js";

// These cues select requests for review. They never count as positive votes.
const criterion =
  "When practical, make separate commits for distinct units of work. Include explicit requests for commits per fix, issue or stage, multiple commits grouped by feature or change, or repeated checkpoints. Conditional requests count. Exclude a single isolated or rollback commit, merely inspecting or testing commits, and generic requests to commit locally. Oppose only explicit instructions to combine the work or avoid splitting it.";

// Delaying a commit is not a choice about grouping. "One commit per
// change" has the opposite meaning from "one commit for all changes".
const contrary =
  /\b(?:(?:one|single) (?:local |git )?commit\b(?!\s+(?:per|for each|for every|after each)\b)|commit\b.{0,35}\b(?:everything|all changes|both)\b.{0,12}\btogether\b|(?:squash|combine|bundle|fold)\b.{0,48}\bcommits?\b|(?:never|avoid|do not|don['’]t|stop) (?:\w+ ){0,3}(?:split\w*|separat\w*|group\w*|checkpoint\w*|multiple commits|commits? per)\b|never (?:make |create )?(?:local )?commits?\b)/i;
const perUnit =
  /\b(?:commit(?:s|ting)?\b.{0,38}\b(?:per|between|each|every)\b.{0,22}\b(?:fix(?:es)?|issues?|changes?|features?|tickets?|tasks?|steps?|stages?|phases?|items?|milestones?)|(?:each|every)\b.{0,40}\b(?:own|separate|individual) (?:local |git )?commit)\b/i;
const groups =
  /\b(?:commits\b.{0,72}\b(?:group\w*|distinct|separate|independent|by feature|by issue|checkpoints?)|(?:group\w*|split|separate|independent|individual|distinct|atomic|multiple|several|two|three|few)\b.{0,48}\bcommits|commit\b.{0,48}\b(?:individually|separately))\b/i;

export function commitGroupingHypothesis(
  requests: readonly ReviewExample[]
): Hypothesis {
  const examples: ReviewExample[] = [];
  for (const r of requests) {
    if (!/\b(?:commits?|committing)\b/i.test(r.body)) continue;
    const potentialConflict = r.potentialConflict || contrary.test(r.body);
    const priority = perUnit.test(r.body) ? 2 : groups.test(r.body) ? 1 : 0;
    if (!potentialConflict && !priority) continue;
    examples.push({ ...r, priority, potentialConflict });
  }
  return { rule: "commits", criterion, examples };
}

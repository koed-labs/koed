// These conservative grammatical checks are discovery features. Review
// determines whether the cited text supports a coherent and useful claim.
export type RequestAction = `request:${string}`;
export type ProblemAction = `problem:${string}`;
export type Action = RequestAction | ProblemAction;

const opposingOrConditional =
  /\b(?:no|not|never|avoid|without|except|only if|instead of)\b|n['’]t\b/i;
const imperativeVerb =
  /^(prepare|draft|put together|open|create|submit|review|check|inspect|write|export|generate|summarize|summarise|document|list|compare|rename|remove|delete|enable|disable|explain|verify|validate|format|update|fix|run|test|build|publish|archive|extract|convert|sort|send|fetch|use|prefer|choose|keep|edit|modify|change|alter|touch)\s+/i;
const targetBoundary =
  /\s+(?:for|with|using|to|on|from|in|into|as|and|including|covering|plus|after|before)\s+|[,.!?;](?=\s|$)|\n/i;
const uncertainProblem =
  /\b(?:if|whether|might|may|maybe|possibly|potentially|could have|would have|should have)\b/i;
const literalConstraint =
  /`[^`]+`|\b[\w-]+(?:[./][\w-]+)+\b|(?:^|\s)--[a-z][\w-]*|\b[A-Z][A-Z0-9]+-\d+\b/g;
const outputFormat =
  /\bas (?:a |an )?(json|tsv|csv|yaml|markdown|xml|pdf|text)\b/gi;
const issuePhrase =
  /^(?:the |a |an )?([\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+){0,4}?) (ran out of order|were applied out of order|were executed out of order|executed out of order|timed out|timeouts?|failed|stalled|crashed|deadlocked|hung|was blocked|were blocked|returned (?:http )?[45]\d{2})\b/iu;

const articles = /^(?:a|an|the|this|our|my|any)\s+/i;
const correction =
  /^(?:actually[, ]+|instead[, ]+|going forward[, ]+|from now on[, ]+|make sure to\s+|remember to\s+)/i;
const negative = /^(never|do not|don['’]t|avoid|stop)\s+/i;
const qualifier =
  /\b(?:only|unless|except|if|when|without|instead of|do not|don['’]t|never|no|not|avoid|after|before|during|using|to|from|in|on)\b|\bfor (?:production|staging|development|windows|macos|linux)\b/i;
const localScope =
  /\s+(?:(?:for|in) (?:this|the|our) (?:repo(?:sitory)?|project)|(?:on|from) this branch|here)$/i;
const modifier = /\s+(?:for|in|on|with|using|from|to|after|before|during)\s+/i;
const editVerbs = /^(?:edit|modify|change|alter|touch|update)$/;
const gerundVerbs: Readonly<Record<string, string>> = {
  editing: "edit",
  modifying: "modify",
  changing: "change",
  altering: "alter",
  touching: "touch",
  updating: "update",
  using: "use",
  running: "run",
  writing: "write",
  deleting: "delete",
  publishing: "publish"
};
const completedStates = {
  applied: "applied",
  run: "applied",
  executed: "applied",
  deployed: "deployed",
  published: "published",
  released: "released",
  merged: "merged",
  committed: "committed"
} as const;
const states = Object.keys(completedStates).join("|");
const followingState = new RegExp(
  `^(.+?) that (?:has|have|had|was|were) (?:already )?(?:been )?(${states})$`,
  "i"
);
const precedingState = new RegExp(
  `^(?:existing )?(?:already )?(${states}) (.+)$`,
  "i"
);

function constrainedTarget(raw: string) {
  const text = raw.replace(articles, "");
  const following = text.match(followingState);
  const preceding = text.match(precedingState);
  const subject = following?.[1] ?? preceding?.[2] ?? text;
  const state = following?.[2] ?? preceding?.[1];
  const normalized = state
    ? subject
        .replace(/ies$/i, "y")
        .replace(/(ch|sh|x|z|ss)es$/i, "$1")
        .replace(/([^s])s$/i, "$1")
    : subject;
  return state
    ? [normalized, completedStates[state as keyof typeof completedStates]]
    : [normalized];
}

export function requestAction(text: string): RequestAction | undefined {
  const cleaned = text
    .trim()
    .replace(/^(?:(?:please|could you|can you|would you)\s+)+/i, "")
    .replace(correction, "");
  const negation = cleaned.match(negative)?.[0];
  const imperative = cleaned
    .slice(negation?.length ?? 0)
    .replace(/^always\s+/i, "")
    .replace(/[.?!]+$/, "")
    .replace(localScope, "");
  const tactic = /^(?:avoid|stop)\b/i.test(negation ?? "")
    ? imperative.replace(
        /^\w+/,
        (form) => gerundVerbs[form.toLowerCase()] ?? form
      )
    : imperative;
  // "Use X instead of Y" and "Use X here" share the positive instruction
  // to use X. Explicit prohibitions and limiting clauses remain separate.
  const choice = /^(?:use|prefer|choose)\b/i.test(tactic);
  const alternative =
    choice && !negation
      ? tactic.match(
          /^prefer\b/i.test(tactic)
            ? /\s+(?:instead of|over)\s+/i
            : /\s+instead of\s+/i
        )
      : undefined;
  const command = tactic.slice(0, alternative?.index);
  const limit = command.match(qualifier);
  const alternativeTail = alternative
    ? tactic.slice(alternative.index! + alternative[0].length)
    : "";
  const alternativeLimit =
    alternativeTail.match(qualifier) ?? alternativeTail.match(modifier);
  if (limit?.index === 0) return undefined;
  const instruction = command.slice(0, limit?.index).trim();
  const verb = instruction.match(imperativeVerb)?.[1]?.toLowerCase();
  if (!verb) return undefined;
  const described = instruction.slice(verb.length).trim().replace(articles, "");
  const precise =
    Boolean(negation) || choice || editVerbs.test(verb) || verb === "keep";
  const boundary = described.match(precise ? modifier : targetBoundary);
  const target = described
    .slice(0, boundary?.index)
    .trim()
    .replace(/\s+/g, " ");
  if (!target || target.split(" ").length > (precise ? 10 : 5))
    return undefined;
  if (/\b(?:no|not|never)\b|n['’]t\b/i.test(target)) return undefined;

  const object = /^(?:pr|pull request)$/i.test(target)
    ? "pull request"
    : precise
      ? constrainedTarget(target.toLowerCase())
      : target.toLowerCase();
  const operation =
    ["prepare", "draft", "put together"].includes(verb) ||
    (object === "release notes" && verb === "write")
      ? "prepare"
      : object === "pull request" && ["open", "create", "submit"].includes(verb)
        ? "open"
        : object === "pull request" &&
            ["review", "check", "inspect"].includes(verb)
          ? "review"
          : choice
            ? "use"
            : editVerbs.test(verb)
              ? "edit"
              : verb;
  const constraints = [
    ...(limit
      ? [command.slice(limit.index).toLowerCase().replace(/\s+/g, " ")]
      : []),
    ...(alternativeLimit
      ? [
          alternativeTail
            .slice(alternativeLimit.index)
            .toLowerCase()
            .replace(/\s+/g, " ")
        ]
      : []),
    ...(precise && boundary?.index !== undefined
      ? [
          described
            .slice(boundary.index)
            .trim()
            .toLowerCase()
            .replace(/\s+/g, " ")
        ]
      : []),
    ...[...text.matchAll(literalConstraint)].map(([literal]) => literal.trim()),
    ...[...text.matchAll(outputFormat)].map(([, format]) =>
      format!.toLowerCase()
    )
  ];
  return `request:${JSON.stringify([negation ? "negative" : "positive", operation, object, [...new Set(constraints)].sort()])}`;
}

export function problemAction(anchor: string): ProblemAction | undefined {
  if (opposingOrConditional.test(anchor)) return undefined;
  const match = anchor.trim().toLowerCase().match(issuePhrase);
  if (!match) return undefined;
  const [, subject, failure] = match;
  const condition = failure!.endsWith("out of order")
    ? "out of order"
    : failure!
        .replace(/^timeouts?$/, "timed out")
        .replace(/^were blocked$/, "was blocked");
  return `problem:${subject}:${condition}`;
}

export function isBoilerplate(text: string): boolean {
  return /^(?:thanks?(?: you)?|ok(?:ay)?|got it|sounds good|ack)[.!\s]*$/i.test(
    text
  );
}

export function groundedAnchors(
  text: string,
  anchors: readonly string[]
): string[] {
  return anchors.filter((anchor) => anchor.trim() && text.includes(anchor));
}

export function groundedProblems(
  text: string,
  anchors: readonly string[]
): { action: ProblemAction; anchor: string }[] {
  const excerpts = text.split(/[.!?\n]+/);
  return anchors.flatMap((anchor) => {
    const action = problemAction(anchor);
    const supported = excerpts.some(
      (excerpt) =>
        excerpt.includes(anchor) &&
        !opposingOrConditional.test(excerpt) &&
        !uncertainProblem.test(excerpt)
    );
    return action && supported ? [{ action, anchor }] : [];
  });
}

// These conservative grammatical checks are discovery features. Review
// determines whether the cited text supports a coherent and useful claim.
export type RequestAction = `request:${string}`;
export type ProblemAction = `problem:${string}`;
export type Action = RequestAction | ProblemAction;

const opposingOrConditional =
  /\b(?:no|not|never|avoid|without|except|only if|instead of)\b|n['’]t\b/i;
const imperativeVerb =
  /^(prepare|draft|put together|open|create|submit|review|check|inspect|write|export|generate|summarize|summarise|document|list|compare|rename|remove|delete|enable|disable|explain|verify|validate|format|update|fix|run|test|build|publish|archive|extract|convert|sort|send|fetch)\s+/i;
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

export function requestAction(text: string): RequestAction | undefined {
  if (opposingOrConditional.test(text)) return undefined;
  const imperative = text
    .trim()
    .replace(/^(?:(?:please|could you|can you|would you)\s+)+/i, "");
  const verb = imperative.match(imperativeVerb)?.[1]?.toLowerCase();
  if (!verb) return undefined;
  const target = imperative
    .slice(verb.length)
    .trim()
    .replace(/^(?:a|an|the|this|our|my)\s+/i, "")
    .split(targetBoundary)[0]
    ?.trim()
    .replace(/\s+/g, " ");
  if (!target || target.split(" ").length > 5) return undefined;

  const object = /^(?:pr|pull request)$/i.test(target)
    ? "pull request"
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
          : verb;
  const constraints = [
    ...[...text.matchAll(literalConstraint)].map(([literal]) => literal.trim()),
    ...[...text.matchAll(outputFormat)].map(([, format]) =>
      format!.toLowerCase()
    )
  ];
  return `request:${operation}:${object}:${JSON.stringify([...new Set(constraints)].sort())}`;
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

export function groundedProblemActions(
  text: string,
  anchors: readonly string[]
): ProblemAction[] {
  const excerpts = text.split(/[.!?\n]+/);
  return anchors.flatMap((anchor) => {
    const action = problemAction(anchor);
    const supported = excerpts.some(
      (excerpt) =>
        excerpt.includes(anchor) &&
        !opposingOrConditional.test(excerpt) &&
        !uncertainProblem.test(excerpt)
    );
    return action && supported ? [action] : [];
  });
}

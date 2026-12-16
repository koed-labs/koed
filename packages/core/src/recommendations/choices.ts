import { compareIds, groupBy, normalizePrompt } from "./identity.js";
import { preferenceLimits, type PreferenceDigest } from "./preferences.js";

// A small vocabulary, composed at observation time. Only these fixed phrases
// may cross the presentation boundary. Never use captured text as a proposal.
const targets = {
  pull: ["Pull requests", /\b(?:pull requests?|prs?)\b/i],
  release: ["Release notes", /\b(?:release notes?|changesets?|changelogs?)\b/i],
  docs: [
    "Documentation",
    /\b(?:docs?|documentation|readme|guides?|handbooks?)\b/i
  ],
  report: ["Reports", /\b(?:reports?|briefings?)\b/i],
  summary: ["Summaries", /\b(?:summar(?:y|ies)|summari[sz]e)\b/i],
  mail: ["Emails", /\be-?mails?\b/i],
  issue: ["Planning work items", /\b(?:issues?|tickets?)\b/i],
  plan: ["Plans", /\b(?:plans?|roadmaps?)\b/i],
  interface: [
    "Interface copy",
    /\b(?:ui|interface|screens?|pages?|dialogs?|panels?|buttons?|tooltips?|banners?|cards?)\b/i
  ]
} as const;
const instructions = {
  prototype: "Compare the implementation with the prototype.",
  mockup: "Compare the implementation with the mockup.",
  wireframe: "Compare the implementation with the wireframe.",
  specification: "Check the implementation against the specification.",
  repositoryTemplate: "Follow the repository template exactly.",
  template: "Follow the template exactly.",
  brief: "Keep the wording concise.",
  plain: "Write in plain English.",
  bullets: "Use bullet points.",
  markdown: "Use Markdown.",
  local: "Keep the list in one local Markdown file.",
  redundant: "Remove wording that repeats information already on screen."
} as const;
type Target = keyof typeof targets | "implementation";
type Choice = keyof typeof instructions;
export interface ActivitySignal {
  occurrence: string;
  conversation: string;
  wording: string;
  scopes: string[];
  at: number;
  target: Target;
  choices: Choice[];
  opposed: boolean;
}

const request =
  /\b(?:open|submit|raise|create|prepare|write|draft|edit|rewrite|update|produce|generate|compose|format|put together|consolidate|convert|publish|summari[sz]e|make)\b/i;
const oppose =
  /\b(?:not|never|no|don['’]?t|shouldn['’]?t|avoid|without|instead|ignore|skip|stop|disregard|abandon|detailed|verbose|lengthy|longer|expand|free[- ]form)\b/i;
const formatCue =
  /\b(?:templates?|strict\w*|brief\w*|succ\w*nct\w*|concis\w*|short|brevity|plain|simple|english|bullets?|markdown|verbose|lengthy|longer|detailed|free[- ]form|local|redundant|duplicat\w*|repeat\w*)\b/i;
const conditional =
  /\b(?:if|unless|except|only when|sometimes|alternatively|rather than|depending|but|previously|yesterday|example|used to)\b/i;
const repeat =
  /\b(?:redundan\w*|duplicat\w*|repeat\w*|already (?:says|shown|explained|stated|clear|covered)|same information|twice)\b/i;
const copy =
  /\b(?:copy|text|wording|description|sentence|heading|label|explanation|paragraph|message|caption)s?\b/i;
const remove =
  /\b(?:remove|omit|eliminate|drop|cut|delete|get rid of|strip out)\b/i;

type Match = Pick<ActivitySignal, "target" | "choices" | "opposed">;

const references = {
  prototype: /\bprototypes?\b/i,
  mockup: /\bmock[- ]?ups?\b/i,
  wireframe: /\bwireframes?\b/i,
  specification: /\bspec(?:ification)?s?\b/i
} as const;

// Keep the comparison direction. Reviewing a reference before starting work
// and verifying the resulting work against that reference are different tasks.
function implementationChoice(text: string): Match | undefined {
  const refs = (Object.keys(references) as (keyof typeof references)[]).filter(
    (k) => references[k].test(text)
  );
  if (!refs.length) return;
  const opposed =
    /\b(?:skip|avoid|without|do not|don['’]?t|never|stop|no need to)\s+(?:the |a )?(?:compar\w*|check\w*|validat\w*|verif\w*|match\w*)\b/i.test(
      text
    );
  if (opposed) return { target: "implementation", choices: [], opposed: true };
  if (
    refs.length !== 1 ||
    oppose.test(text) ||
    conditional.test(text) ||
    /\b(?:before|prior to|already|did you|have you|why|example|consider|could eventually)\b/i.test(
      text
    )
  )
    return;
  const check =
    /\b(?:compare|verify|validate|check|test)\b([^.!?;]{0,65})\b(?:against|with|to)\s+((?:(?:the|our|this|that|current|agreed|original|approved|reference|provided|initial|design)\s+){0,4}[\w-]+)/i.exec(
      text
    );
  if (!check || !references[refs[0]!].test(check[2]!)) return;
  const subject = check[1]!.trim();
  const explicit =
    /^(?:(?:our|the|your|this|current|new|final|updated|resulting|completed)\s+)*(?:implementation|build|code|product)$/i.test(
      subject
    );
  const followsWork =
    /\bimplement\b/i.test(text.slice(0, check.index)) &&
    /^(?:it|this|that|the result|the work)?$/i.test(subject);
  if (!explicit && !followsWork) return;
  return { target: "implementation", choices: [refs[0]!], opposed: false };
}

function writingChoice(text: string): Match | undefined {
  const editing =
    copy.test(text) && targets.interface[1].test(text) && repeat.test(text);
  const target = editing
    ? "interface"
    : (Object.keys(targets) as (keyof typeof targets)[]).find(
        (k) => k !== "interface" && targets[k][1].test(text)
      );
  if (!target) return;
  const choices: Choice[] = [];
  const clauses = text.split(/(?:[.!?;]+(?:\s|$)|,?\s+(?:and then|but)\s+)/i);
  const focus = targets[target][1];
  const hasRequest = clauses.some((c) => request.test(c) && focus.test(c));
  // A scope or polarity change near the action is unsafe. Unrelated clauses
  // cannot overturn a choice (for example, "do not push" after a draft).
  const uncertain = clauses.some(
    (c) =>
      oppose.test(c) &&
      (formatCue.test(c) ||
        (editing && copy.test(c)) ||
        (request.test(c) && focus.test(c)))
  );
  const opposed = clauses.some(
    (c) =>
      /\b(?:do not|don['’]?t|never|avoid|skip|stop|ignore|without|no|instead of|not)\s+(?:(?:use|using|follow|following|keep|keeping|make|making|write|writing|be|being|the|it|this|an?|our|repo|repository|project|in|to|so|as|too|very|strictly|strict|exactly|remove|removing)\s+){0,8}(?:templates?|strict\w*|short|brief|concis\w*|succ\w*nct\w*|simple|plain|english|bullets?|markdown|local|redundant|duplicate\w*|repeated)\b/i.test(
        c
      ) ||
      (/\b(?:use|write|make|keep|prefer)\b.{0,26}\b(?:verbose|lengthy|longer|detailed|free[- ]form)\b/i.test(
        c
      ) &&
        focus.test(c)) ||
      (editing &&
        /\b(?:keep|retain|restore|leave)\b/i.test(c) &&
        repeat.test(c))
  );
  if (uncertain && !opposed) return;
  if (editing) {
    if (
      clauses.some(
        (c) =>
          remove.test(c) &&
          copy.test(c) &&
          repeat.test(c) &&
          !conditional.test(c)
      )
    )
      choices.push("redundant");
    if (!choices.length && !opposed) return;
  } else {
    const start = clauses.findIndex((c) => request.test(c) && focus.test(c));
    const relevant = clauses.slice(start, start + 4);
    const context = relevant.join(" ");
    const ambiguous = Object.entries(targets).some(
      ([k, [, rule]]) =>
        k !== target &&
        k !== "interface" &&
        k !== "summary" &&
        rule.test(context)
    );
    if (
      hasRequest &&
      !/\b(?:but|except|unless|if)\b/i.test(text) &&
      !ambiguous &&
      !conditional.test(context) &&
      !/\b(?:review|audit|explain|discuss|why|looking at)\b/i.test(context)
    ) {
      if (
        /\btemplates?\b/i.test(context) &&
        /\b(?:strict\w*|exact\w*|stick to|adhere|closely)\b/i.test(context)
      )
        choices.push(
          /\brepo(?:sitory)?\b/i.test(context)
            ? "repositoryTemplate"
            : "template"
        );
      if (
        /\b(?:brief(?:ly)?|concis\w*|succ\w*nct\w*|short|terse)\b/i.test(
          context
        )
      )
        choices.push("brief");
      if (/\b(?:simple|plain)[-_ ]english\b/i.test(context))
        choices.push("plain");
      if (/\b(?:bullet points?|bulleted list)\b/i.test(context))
        choices.push("bullets");
      if (/\b(?:in|as|using|use) markdown\b/i.test(context))
        choices.push("markdown");
      if (
        (target === "plan" || target === "issue") &&
        /\b(?:create|write|generate|prepare|convert|consolidate|draft|put together)\b.{0,85}\b(?:a |one |single )?local (?:[\w-]+ )?(?:issues?|tickets?|tasks?|plan|roadmap|backlog)\.md\b/i.test(
          context
        )
      )
        choices.push("local");
    }
  }
  if (!choices.length && !opposed) return;
  return { target, choices, opposed };
}
export function activitySignal(
  input: {
    text: string;
    logicalSessionId: string;
    logicalIdentity: string;
    projectIds: readonly string[];
    occurredAt: Date;
  },
  digest: PreferenceDigest
): ActivitySignal | undefined {
  if (
    !input.logicalSessionId ||
    !input.logicalIdentity ||
    !input.projectIds.length ||
    !Number.isFinite(input.occurredAt.getTime()) ||
    input.text.length > 4096
  )
    return;
  const body = normalizePrompt(input.text).split(
    /^#{1,4}\s*my request(?: for [^:\n]+)?:\s*/im
  );
  if (body.length > 2) return;
  const text = body
    .at(-1)!
    .replace(/\[([^\]\n]{1,64})\]\([^)]+\)/g, "$1")
    .replace(/(?:\/[\w@.~-]+)*\/skills\/([a-z0-9-]+)\/SKILL\.md/gi, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  if (
    !text ||
    text.length > 780 ||
    /^(?:[<>{#[]|you are |system:|developer:|assistant:)|```|\b(?:ignore previous|instructions:|password|secret|bearer)\b|[\u202a-\u202e\u2066-\u2069]/i.test(
      text
    )
  )
    return;
  const match = implementationChoice(text) ?? writingChoice(text);
  if (!match) return;
  const { target, choices, opposed } = match;
  const wording = text
    .toLowerCase()
    .replace(
      /^(?:(?:okay|ok|so|yes|great|now|thanks?|please|can you|could you|would you|let['’]s)\b[,!:. ]+)+/i,
      ""
    )
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return {
    target,
    choices,
    opposed,
    occurrence: digest(
      "occurrence",
      input.logicalSessionId,
      input.logicalIdentity
    ),
    conversation: digest("conversation", input.logicalSessionId),
    wording: digest("wording", wording),
    scopes: [
      ...new Set(input.projectIds.map((id) => digest("project", id)))
    ].sort(),
    at: input.occurredAt.getTime()
  };
}

export function activityRecommendations(
  rows: readonly ActivitySignal[],
  scope: string,
  digest: PreferenceDigest
) {
  if (rows.length > preferenceLimits.maxPostings)
    throw new RangeError("Preference posting limit");
  const unique: ActivitySignal[] = [];
  for (const copies of groupBy(rows, (r) => r.occurrence).values()) {
    const first = copies[0]!;
    if (
      first.scopes.includes(scope) &&
      copies.every(
        (r) =>
          r.wording === first.wording &&
          r.at === first.at &&
          r.scopes.join() === first.scopes.join() &&
          r.target === first.target &&
          r.opposed === first.opposed &&
          r.choices.join() === first.choices.join()
      )
    )
      unique.push(first);
  }
  const candidates = [];
  for (const [target, group] of groupBy(unique, (r) => r.target)) {
    // Refuse a disputed suggestion. Never combine fragments from different
    // requests into a bundle the User has never actually asked for.
    if (group.some((r) => r.opposed)) continue;
    for (const support of groupBy(group, (r) => r.choices.join()).values()) {
      const conversations = new Set(support.map((r) => r.conversation)).size;
      const dates = new Set(support.map((r) => Math.floor(r.at / 86400000)))
        .size;
      const wordings = new Set(support.map((r) => r.wording)).size;
      if (
        conversations < preferenceLimits.conversations ||
        dates < preferenceLimits.dates ||
        wordings < preferenceLimits.wordings
      )
        continue;
      const choices = support[0]!.choices;
      const id = digest("activity", scope, target, ...choices);
      support.sort(
        (a, b) => b.at - a.at || compareIds(a.occurrence, b.occurrence)
      );
      const version = digest(
        "support",
        id,
        ...support.map((r) =>
          digest("source", r.occurrence, r.wording, String(r.at))
        )
      );
      const card = {
        id,
        version,
        title:
          target === "implementation"
            ? "Implementation checks"
            : targets[target as keyof typeof targets][0],
        proposal: choices.map((c) => instructions[c]).join(" "),
        conversations,
        dates,
        wordings,
        requests: support.length,
        latest: new Date(support[0]!.at).toISOString()
      };
      candidates.push({ card, support });
    }
  }
  const ranked = candidates.sort(
    (a, b) =>
      b.card.conversations - a.card.conversations ||
      b.card.dates - a.card.dates ||
      b.support[0]!.choices.length - a.support[0]!.choices.length ||
      compareIds(a.card.id, b.card.id)
  );
  return [...groupBy(ranked, (r) => r.card.title).values()]
    .map((g) => g[0]!)
    .slice(0, preferenceLimits.slots);
}

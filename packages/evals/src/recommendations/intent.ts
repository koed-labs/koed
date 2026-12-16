// Offline candidate selection. A shared term is a reason to compare two
// examples, never sufficient evidence that they express the same rule.
import {
  compareIds,
  groupBy,
  normalizePrompt
} from "@koed-labs/core/recommendations";

export interface StudyRequest {
  id: string;
  session: number;
  scopes: readonly number[];
  time: number;
  text: string;
}

const intro =
  /^(?:(?:okay|ok|sure|thanks?|great|yes|right|now|perfect|excellent|next|actually|so|please)[,!:. ]+|(?:can|could|would|will) you (?:please )?|i(?: would|['’]d) like (?:you )?to |i (?:want|need) (?:you )?to |let['’]s )+/i;
const scaffolding =
  /^(?:<|#{1,5}\s|\{|\[|system:|developer:|you are (?:a|the)\b|ignore (?:all|previous)|AGENTS\.md|CLAUDE\.md)/i;
const coordination =
  /^(?:ok(?:ay)?|yes|no|great|thanks?|continue|approved?|done|please|proceed|go ahead|what['’]?s next|start|next|with that|progress update|status update|[\s.,?!])+$/i;
const task =
  /\b(?:add|apply|address|alter|audit|build|change|check|clean|close|collect|combine|commit|compare|complete|configure|convert|create|debug|delete|deploy|design|develop|discuss|document|draft|edit|ensure|evaluate|explain|export|extract|find|finish|fix|format|generate|group|help|implement|improve|include|inspect|install|investigate|keep|limit|list|look|make|merge|monitor|move|open|organise|organize|plan|prefer|prepare|propose|provide|publish|push|rebuild|refactor|release|remove|rename|replace|report|resolve|restart|review|run|save|send|set|show|simplify|split|start|stop|submit|summari[sz]e|test|track|update|use|validate|verify|wait|work|write)\b/i;
const qualifier =
  /\b(?:always|never|only|without|instead|rather than|unless|except|avoid|do not|don['’]t|no need|prefer|using|by default|while|during|when|before|after|until|if|each|every|per|separate|follow|same|single|strict\w*|must|should|make sure|ensure|agree|explicit\w*)\b/i;
// Independent vocabulary axes. No pairing, examples, source IDs, Project
// names or reviewed labels are built into the detector.
const topics: Record<string, RegExp> = {
  planning: /\b(?:plan|proposal|strategy|roadmap|scope|approach)\w*\b/i,
  work: /\b(?:tasks?|tickets?|issues?|backlog|tracker|milestones?|todos?)\b/i,
  docs: /\b(?:docs?|documentation|readme|guide|notes|changelog|handbook|summary)\b/i,
  delivery: /\b(?:pull requests?|prs?|merge requests?|mrs?)\b/i,
  revision:
    /\b(?:commits?|committing|commitment|checkpoints?|staged?|staging)\b/i,
  integration: /\b(?:branch(?:es)?|merge|rebase|diff|push|checkout|main)\b/i,
  verification:
    /\b(?:tests?|testing|suite|checks?|validation|verify|lint|typecheck|qa)\b/i,
  automation: /\b(?:ci|workflow|actions?|pipelines?|jobs?|automations?)\b/i,
  critique:
    /\b(?:review\w*|audit|feedback|threads?|comments?|findings?|critiqu\w*)\b/i,
  repair: /\b(?:fix\w*|resolv\w*|address\w*|correct\w*|remedia\w*)\b/i,
  presentation:
    /\b(?:ui|ux|copy|text|labels?|headings?|buttons?|titles?|tooltips?|interface|descriptions?|layout|panels?)\b/i,
  design:
    /\b(?:prototype\w*|mock.?up\w*|design\w*|wireframes?|screenshots?|visual\w*)\b/i,
  deliveryNotes: /\b(?:hand.?off|briefing|context|next session|onboard\w*)\b/i,
  implementation: /\b(?:implement\w*|coding|build\w*|execution|develop\w*)\b/i,
  runtime:
    /\b(?:launch|relaunch|restart|refresh|deploy\w*|rebuild|server|runtime|install)\b/i,
  storage:
    /\b(?:database|schema|migrations?|storage|tables?|columns?|backfill)\b/i,
  compatibility:
    /\b(?:compatib\w*|legacy|deprecated?|breaking|versions?|alpha|beta)\b/i,
  tooling: /\b(?:skills?|tools?|agents?|workers?|models?|plugins?|scripts?)\b/i,
  communication:
    /\b(?:explain\w*|writ\w*|explanation|language|english|wording|summari[sz]\w*|audience)\b/i
};
const cues: Record<string, RegExp> = {
  fidelity:
    /\b(?:match|strict\w*|exact\w*|templat\w*|compar\w*|against|adhere|consistent|faithful\w*|as agreed|first pass|follow|align\w*)\b/i,
  style:
    /\b(?:simpl\w*|plain|english|readab\w*|brief\w*|concise\w*|succ\w*nct\w*|short\w*|terminology|jargon|clarity|clearer)\b/i,
  omission:
    /\b(?:remove|omit|redund\w*|unnecessar\w*|obvious|fewer|less|eliminate|duplicat\w*|hid\w*|verbose|repeat\w*)\b/i,
  division:
    /\b(?:separat\w*|independen\w*|individual\w*|each|per|atomic|distinct|isolat\w*|group\w*|together|single|parallel|batches|stages?)\b/i,
  restriction:
    /\b(?:only|unless|necessar\w*|essential|avoid|skip|exclude|except|without|do not|don['’]t|never|no need|limit\w*|rather than|instead)\b/i,
  sequence:
    /\b(?:before|after|then|prior to|first|once|while|during|until|as (?:we|you)|at the end|next step)\b/i,
  approval:
    /\b(?:approv\w*|confirm\w*|agreement|agree|permission|wait|pause|ask me|stop|proceed|discuss)\b/i,
  location:
    /\b(?:local\w*|directory|folder|file|path|desktop|save|place|stored?|root)\b|\.[a-z]{2,5}\b/i,
  continuity:
    /\b(?:updat\w*|progress|completed?|checked off|tick\w* off|maintain|keep|track\w*|reflect\w*|mark|monitor|watch\w*)\b/i,
  standard:
    /\b(?:always|prefer\w*|generally|default|going forward|remember|future|every|where possible|typically|normally|convention\w*|should)\b/i
};
function tags(text: string, rules: Record<string, RegExp>) {
  return Object.keys(rules).filter((k) => rules[k]!.test(text));
}

// A lead for ordered review, never evidence of a completed fix.
export function requestsReviewFollowUp(text: string) {
  return /\bwork through\b.{0,55}\b(?:review|audit) (?:findings?|comments?|feedback|issues?)\b/iu.test(
    text
  );
}

export function extractRequest(r: StudyRequest) {
  const text = normalizePrompt(r.text);
  if (
    !text ||
    text.length > 4096 ||
    scaffolding.test(text) ||
    coordination.test(text)
  )
    return;
  const body = text.replace(intro, "").trim();
  if (!body || scaffolding.test(body) || coordination.test(body)) return;
  const clauses = body
    .split(/(?:[.;!?]\s+|\n+|,?\s+and then\s+)/i)
    .filter(Boolean);
  const tasks = clauses.filter((c) => task.test(c));
  const constraints = clauses.filter((c) => qualifier.test(c));
  const targets = tags(body, topics);
  if (!targets.includes("repair") && requestsReviewFollowUp(body))
    targets.push("repair");
  const modifiers = tags(body, cues);
  if (!tasks.length && !(constraints.length && targets.length)) return;
  const wording = body
    .toLowerCase()
    .replace(/\d+/g, "0")
    .match(/[\p{L}\p{N}_.-]+/gu)
    ?.join(" ");
  if (!wording || wording.split(" ").length < 3) return;
  const literals = [
    ...new Set(
      body
        .toLowerCase()
        .match(/\b[a-z][\w-]{1,32}(?:\.[a-z]{2,5}|-[a-z]{2,20})\b/g) ?? []
    )
  ].slice(0, 6);
  return {
    id: r.id,
    session: r.session,
    time: r.time,
    scopes: r.scopes,
    body,
    wording,
    tasks,
    constraints,
    targets,
    modifiers,
    literals
  };
}
type Extracted = NonNullable<ReturnType<typeof extractRequest>>;
export type IndexedRequest = Extracted & { scope: number };
export const support = (rs: readonly IndexedRequest[]) => ({
  sessions: new Set(rs.map((r) => r.session)).size,
  dates: new Set(rs.map((r) => Math.floor(r.time / 86400000))).size,
  wordings: new Set(rs.map((r) => r.wording)).size
});
export function qualifies(rs: readonly IndexedRequest[]) {
  if (new Set(rs.map((r) => r.scope)).size !== 1) return false;
  const n = support(rs);
  return n.sessions >= 4 && n.dates >= 3 && n.wordings >= 3;
}

export function buildIntentBlocks(rows: readonly StudyRequest[]) {
  const unique = new Map<string, StudyRequest>();
  for (const row of rows) {
    const old = unique.get(row.id);
    if (old && JSON.stringify(old) !== JSON.stringify(row))
      throw new Error("Conflicting study request");
    unique.set(row.id, row);
  }
  const requests: IndexedRequest[] = [];
  const blocks = new Map<string, IndexedRequest[]>();
  for (const row of unique.values()) {
    const r = extractRequest(row);
    if (!r) continue;
    for (const scope of new Set(r.scopes)) {
      const item = { ...r, scope };
      requests.push(item);
      const add = (key: string) => {
        const id = scope + ":" + key;
        const bucket = blocks.get(id) ?? [];
        bucket.push(item);
        blocks.set(id, bucket);
      };
      for (const target of item.targets) {
        for (const cue of item.modifiers) add(target + ":" + cue);
        for (const other of item.targets)
          if (other > target) add(target + "+" + other);
      }
      for (const literal of item.literals) add("literal:" + literal);
    }
  }
  const order = (a: IndexedRequest, b: IndexedRequest) =>
    a.time - b.time || compareIds(a.id, b.id);
  const eligible = [...blocks]
    .filter(([, group]) => qualifies(group))
    .map(([key, group]) => ({ key, items: group.sort(order) }))
    .sort((a, b) => compareIds(a.key, b.key));
  return { requests: requests.sort(order), eligible };
}

// Pairs are research leads. A later request is not proof that the first
// action succeeded. Preserve both sources and their order for review.
export function transitions(rows: readonly IndexedRequest[]) {
  const pairs = new Map<string, [IndexedRequest, IndexedRequest][]>();
  for (const items of groupBy(rows, (r) =>
    JSON.stringify([r.scope, r.session])
  ).values()) {
    const ordered = [...items].sort(
      (a, b) => a.time - b.time || compareIds(a.id, b.id)
    );
    for (const [i, later] of ordered.entries()) {
      for (const earlier of ordered.slice(Math.max(0, i - 4), i)) {
        if (
          later.time <= earlier.time ||
          later.time - earlier.time > 86400000 ||
          later.wording === earlier.wording
        )
          continue;
        for (const from of earlier.targets)
          for (const to of later.targets) {
            if (from === to || earlier.targets.includes(to)) continue;
            const key = earlier.scope + ":" + from + ">" + to;
            const bucket = pairs.get(key) ?? [];
            bucket.push([earlier, later]);
            pairs.set(key, bucket);
          }
      }
    }
  }
  return [...pairs]
    .filter(([, pairs]) => qualifies(pairs.map(([, b]) => b)))
    .map(([key, pairs]) => ({ key, pairs }))
    .sort((a, b) => compareIds(a.key, b.key));
}

// Treat review output as untrusted. Only IDs in the exact submitted group
// can count. For ordered pairs, supply the pair ID and the later request's
// metadata after validating both endpoints with the chronological selector.
export function assessIntentEvidence(
  packet: readonly IndexedRequest[],
  positive: readonly string[],
  contrary: readonly string[]
) {
  const allowed = new Map(packet.map((r) => [r.id, r]));
  if (
    allowed.size !== packet.length ||
    new Set(packet.map((r) => r.scope)).size !== 1
  )
    throw new Error("Expected a unique, single-Project evidence packet");
  const resolve = (ids: readonly string[]) =>
    [...new Set(ids)].map((id) => {
      const r = allowed.get(id);
      if (!r) throw new Error("Unknown evidence ID");
      return r;
    });
  const accepted = resolve(positive);
  const conflicts = resolve(contrary);
  return {
    ...support(accepted),
    conflicts: conflicts.length,
    eligible: conflicts.length === 0 && qualifies(accepted)
  };
}

// For already-redacted study text only. Keep the scaffold checks in
// extractRequest after removing an isolated, leading path placeholder.
export function stripRedactedPrefix(text: string) {
  return text.replace(/^\s*(?:\[redacted\]\s+)+/u, "");
}

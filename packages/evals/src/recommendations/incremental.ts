// Offline replay over complete, currently eligible candidate inventories.
// A decision describes one source revision in one rule, never a whole topic.
import { createHash } from "node:crypto";
import { qualifies } from "./intent.js";
import type { IndexedRequest } from "./intent.js";

export interface ReviewContext {
  owner: string;
  scope: number;
  rule: string;
  contract: string;
  generation: string;
}
export interface ReviewExample extends IndexedRequest {
  // Bind both sources of an ordered pair, including their order.
  revision: string;
  priority: number;
  potentialConflict: boolean;
}
type Decision = "support" | "oppose" | "abstain";
interface Observation {
  key: string;
  session: number;
  decision?: Decision;
}
export interface ReviewCache {
  context: string;
  observed: Observation[];
}
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const keyOf = (r: ReviewExample) =>
  digest([
    r.id,
    r.revision,
    r.session,
    r.scope,
    r.time,
    r.wording,
    r.body,
    r.potentialConflict
  ]);

export function planReview(
  context: ReviewContext,
  examples: readonly ReviewExample[],
  previous?: ReviewCache,
  recheckMixed = false
) {
  const { owner, scope, rule, contract, generation } = context;
  const namespace = digest([owner, scope, rule, contract, generation]);
  const rows = [...examples].sort((a, b) => a.id.localeCompare(b.id));
  if (
    new Set(rows.map((r) => r.id)).size !== rows.length ||
    rows.some((r) => r.scope !== scope)
  )
    throw new Error("Expected unique evidence from one Project");
  const old = new Map(
    (previous?.context === namespace ? previous.observed : []).map((r) => [
      r.key,
      r
    ])
  );
  const state = rows.map((r) => ({ r, key: keyOf(r) }));
  const retained = state.flatMap(({ key }) => old.get(key) ?? []);
  const cache: ReviewCache = { context: namespace, observed: retained };
  const positives = state
    .filter(({ key }) => old.get(key)?.decision === "support")
    .map((x) => x.r);
  const opposed = retained.some((x) => x.decision === "oppose");
  const unresolved = state.filter(({ key }) => !old.get(key)?.decision);
  const risky = unresolved.some(({ r }) => r.potentialConflict);
  const fresh = unresolved.filter(({ key }) => !old.has(key));
  const knownSessions = new Set(retained.map((x) => x.session));
  const newSessions = new Set(
    fresh.map((x) => x.r.session).filter((s) => !knownSessions.has(s))
  ).size;
  const eligible = qualifies(positives) && !opposed && !risky;
  const initial = retained.length === 0;
  // Optional sensitivity arm. A mixed first sample can qualify too early.
  // A count increase alone never dispatches a recheck for a consistent group.
  const reviewed = retained.filter((x) => x.decision);
  const mixed =
    recheckMixed &&
    eligible &&
    newSessions >= 3 &&
    reviewed.filter((x) => x.decision === "abstain").length * 4 >=
      reviewed.length;
  const due =
    qualifies(rows) &&
    !opposed &&
    (!eligible || mixed) &&
    (initial || newSessions >= 3 || fresh.some(({ r }) => r.potentialConflict));
  const packet: ReviewExample[] = [];
  if (due) {
    const candidates = (mixed ? fresh : unresolved)
      .map((x) => x.r)
      .sort(
        (a, b) =>
          Number(b.potentialConflict) - Number(a.potentialConflict) ||
          b.priority - a.priority ||
          b.time - a.time ||
          a.id.localeCompare(b.id)
      );
    const sessions = new Set(positives.map((x) => x.session));
    const dates = new Set(positives.map((x) => Math.floor(x.time / 86400000)));
    const wordings = new Set(positives.map((x) => x.wording));
    for (const pass of [0, 1, 2, 3]) {
      for (const r of candidates) {
        if (packet.length === (mixed ? 6 : 10)) break;
        const day = Math.floor(r.time / 86400000);
        if (packet.includes(r)) continue;
        if (
          !r.potentialConflict &&
          ((pass < 3 && sessions.has(r.session)) ||
            (pass < 2 && wordings.has(r.wording)) ||
            (pass === 0 && dates.has(day)))
        )
          continue;
        packet.push(r);
        sessions.add(r.session);
        dates.add(day);
        wordings.add(r.wording);
      }
    }
  }
  const fence = digest([
    namespace,
    state.map((s) => s.key),
    retained,
    packet.map(keyOf)
  ]);
  return {
    cache,
    packet,
    fence,
    positives,
    eligible,
    opposed,
    risky,
    newSessions,
    inventory: state.map(({ key, r }) => ({ key, session: r.session }))
  };
}

// Re-plan from the latest authorised inventory and prior cache before
// committing an answer. Any intervening change invalidates the entire batch.
export function applyReview(
  current: ReturnType<typeof planReview>,
  fence: string,
  decisions: ReadonlyMap<string, Decision>
): ReviewCache {
  const packet = current.packet;
  const ids = new Set(packet.map((r) => r.id));
  if (
    !packet.length ||
    current.fence !== fence ||
    decisions.size !== ids.size ||
    packet.some((r) => !decisions.has(r.id)) ||
    [...decisions.values()].some(
      (v) => !["support", "oppose", "abstain"].includes(v)
    )
  )
    throw new Error("Stale or invalid review response");
  const previous = new Map(current.cache.observed.map((x) => [x.key, x]));
  const reviewed = new Map(packet.map((r) => [keyOf(r), decisions.get(r.id)!]));
  const observed = current.inventory.map(({ key, session }) => {
    const decision = reviewed.get(key) ?? previous.get(key)?.decision;
    return decision ? { key, session, decision } : { key, session };
  });
  return { context: current.cache.context, observed };
}

// A changed request can alter later ordered pairs. Refresh the complete
// affected Conversation in its Project, including removals and late arrivals.
export function updateConversationIndex<T>(
  previous: ReadonlyMap<string, readonly T[]>,
  changed: ReadonlyMap<string, readonly IndexedRequest[]>,
  detect: (rows: readonly IndexedRequest[]) => readonly T[]
) {
  const next = new Map(previous);
  for (const [key, rows] of changed) {
    if (rows.some((r) => conversationKey(r) !== key))
      throw new Error("Mismatched Conversation");
    if (rows.length === 0) next.delete(key);
    else next.set(key, detect(rows));
  }
  return next;
}
export const conversationKey = (r: IndexedRequest) => r.scope + ":" + r.session;

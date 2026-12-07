import { deduplicatePersonalInventoryConversations } from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { coinAge, type CoinAge } from "../coin/coin-age.js";

/**
 * The Project page stage: each Anchor is a magnet, each Conversation a coin.
 * Presentation only. Membership comes from the inventory's recorded reasons;
 * this model never decides whether a Conversation belongs to the Project.
 */

export type StageMagnet = {
  /** The Anchor rule's inclusion ID. */
  id: string;
  kind: "git" | "folder";
  label: string;
  /** Folder path depth; a deeper Folder pulls harder. Git Anchors are 0. */
  depth: number;
  /** Position among the Project's rules; earlier rules win ties. */
  order: number;
};

export { AGED_AFTER_DAYS, coinAge, type CoinAge } from "../coin/coin-age.js";

export type StageCoin = {
  sessionId: string;
  title: string;
  latestAt: string;
  client: "codex" | "claude" | "pi" | null;
  /** 0 for a quick exchange up to 1 for a long session. */
  weight: number;
  /** Recorded turns, which kin-engine sizes the coin by. */
  turns: number;
  age: CoinAge;
  /** Anchor rules reaching this Conversation, strongest pull first. */
  magnets: string[];
  /** Explicitly included, so it stays whatever happens to its Anchors. */
  kept: boolean;
  /** The explicit inclusion's ID, to stop keeping it. */
  keptBy?: string;
};

/** Older coins packed together at the back of a large cluster. */
export type CoinRoll = {
  id: string;
  kind: "roll" | "ingot";
  coins: StageCoin[];
};

export type StageCluster = {
  magnet: StageMagnet;
  /** Loose coins resting here, newest first: this is their strongest pull. */
  coins: StageCoin[];
  rolls: CoinRoll[];
  /** Conversations this magnet reaches that rest at a stronger magnet. */
  reachedElsewhere: number;
};

export type ProjectStage = {
  clusters: StageCluster[];
  /** Kept Conversations no Anchor reaches. */
  pouch: StageCoin[];
  /** Members the inventory gave no reasons for. */
  unsorted: StageCoin[];
  kinPile: { coins: StageCoin[]; rolls: CoinRoll[] };
  total: number;
};

export const LOOSE_COIN_LIMIT = 24;
/** The fewest coins worth a roll: fewer stay loose. */
export const MIN_ROLL_SIZE = 5;
export const ROLL_SIZE = 20;
export const INGOT_SIZE = 100;

const CLIENTS: Record<string, StageCoin["client"]> = {
  codex: "codex",
  "codex-cli": "codex",
  "claude-code": "claude",
  pi: "pi"
};

/** Log scale, so a 255-event session is a full doubloon and 3 events a dime. */
export const coinWeight = (eventCount: number) =>
  Math.max(0, Math.min(1, Math.log2(Math.max(0, eventCount) + 1) / 8));

const folderDepth = (path: string | undefined) =>
  path ? path.split(/[\\/]+/).filter(Boolean).length : 1;

export function stageMagnets(project: DesktopProject): StageMagnet[] {
  return (project.inclusionRules ?? [])
    .filter((rule) => rule.removedAt === null)
    .map((rule, order) =>
      rule.target.kind === "repository"
        ? {
            id: rule.inclusionId,
            kind: "git" as const,
            label: rule.target.repository.anchorDisplay ?? "Git Anchor",
            depth: 0,
            order
          }
        : {
            id: rule.inclusionId,
            kind: "folder" as const,
            label: rule.folderContext?.normalizedPath ?? "Recorded Folder",
            depth: folderDepth(rule.folderContext?.normalizedPath),
            order
          }
    );
}

/** Deepest Folder, then Folder over Git Anchor, then the earlier rule. */
export const pullOrder = (a: StageMagnet, b: StageMagnet) =>
  (a.kind === b.kind ? 0 : a.kind === "folder" ? -1 : 1) ||
  b.depth - a.depth ||
  a.order - b.order;

const newestFirst = (a: StageCoin, b: StageCoin) =>
  (Date.parse(b.latestAt) || 0) - (Date.parse(a.latestAt) || 0) ||
  a.sessionId.localeCompare(b.sessionId);

type CapturedConversation = DesktopProject["threads"][number] & {
  sessionId: string;
};

function stageConversations(project: DesktopProject): CapturedConversation[] {
  const threads = project.threads.filter(
    (thread): thread is CapturedConversation =>
      thread.threadKind !== "subagent" && Boolean(thread.sessionId)
  );
  // A compatibility row may lack the binding another row supplied for the
  // same Session. Reuse that exact identity before merging recorded reasons.
  const bindings = new Map<
    string,
    NonNullable<CapturedConversation["sourceReferences"]>[number]
  >();
  const logicalMemoryIds = new Map<string, string>();
  for (const thread of threads) {
    const binding = thread.sourceReferences?.find(
      (reference) => reference.sessionId === thread.sessionId
    );
    if (binding) bindings.set(thread.sessionId, binding);
    if (thread.logicalMemoryId)
      logicalMemoryIds.set(thread.sessionId, thread.logicalMemoryId);
  }
  return deduplicatePersonalInventoryConversations(
    threads.map((thread) => {
      const binding = bindings.get(thread.sessionId);
      if (binding) {
        if (
          thread.sourceReferences?.some(
            (ref) => ref.sessionId === thread.sessionId
          )
        )
          return thread;
        return {
          ...thread,
          sourceReferences: [...(thread.sourceReferences ?? []), binding]
        };
      }
      const logicalMemoryId =
        thread.logicalMemoryId ?? logicalMemoryIds.get(thread.sessionId);
      return logicalMemoryId ? { ...thread, logicalMemoryId } : thread;
    })
  );
}

export function countDirectConversations(project: DesktopProject): number {
  // Settings groups Conversations matched by an Anchor under that Anchor,
  // even when the User also chose to keep them directly.
  return stageConversations(project).filter(
    ({ membershipReasons }) =>
      membershipReasons?.length &&
      membershipReasons.every((reason) => reason.kind === "session")
  ).length;
}

/** Past the loose limit, the oldest coins pack into ingots, then rolls, so a
 * large cluster stays a small pile. The last roll may be short; a remainder
 * too small for a roll stays loose. */
export function compressCluster(coins: readonly StageCoin[]): {
  coins: StageCoin[];
  rolls: CoinRoll[];
} {
  const sorted = [...coins].sort(newestFirst);
  const over = sorted.length - LOOSE_COIN_LIMIT;
  if (over < MIN_ROLL_SIZE) return { coins: sorted, rolls: [] };
  const short = over % ROLL_SIZE;
  const packedCount = short >= MIN_ROLL_SIZE ? over : over - short;
  const loose = sorted.slice(0, sorted.length - packedCount);
  const packed = sorted.slice(sorted.length - packedCount);
  const rolls: CoinRoll[] = [];
  let at = 0;
  while (packed.length - at >= INGOT_SIZE) {
    rolls.push({
      id: packed[at]!.sessionId,
      kind: "ingot",
      coins: packed.slice(at, at + INGOT_SIZE)
    });
    at += INGOT_SIZE;
  }
  while (at < packed.length) {
    rolls.push({
      id: packed[at]!.sessionId,
      kind: "roll",
      coins: packed.slice(at, at + ROLL_SIZE)
    });
    at += ROLL_SIZE;
  }
  return { coins: loose, rolls };
}

function rollPile(
  coinsToPack: readonly StageCoin[],
  unrolled: ReadonlySet<string>
) {
  const { coins, rolls } = compressCluster(coinsToPack);
  // Group first so unrolling one batch does not repack the others.
  const remaining = rolls.flatMap((roll) => {
    const packed = roll.coins.filter((coin) => {
      if (!unrolled.has(coin.sessionId)) return true;
      coins.push(coin);
      return false;
    });
    return packed.length ? [{ ...roll, coins: packed }] : [];
  });
  return { coins, rolls: remaining };
}

export function buildProjectStage(
  project: DesktopProject,
  now = new Date(),
  unrolled: ReadonlySet<string> = new Set()
): ProjectStage {
  const magnets = stageMagnets(project);
  const byId = new Map(magnets.map((m) => [m.id, m]));
  const resting = new Map<string, StageCoin[]>(magnets.map((m) => [m.id, []]));
  const reached = new Map<string, number>(magnets.map((m) => [m.id, 0]));
  const pouch: StageCoin[] = [];
  const unsorted: StageCoin[] = [];
  const threads = stageConversations(project);
  for (const thread of threads) {
    const reasons = thread.membershipReasons ?? [];
    const pulls = reasons
      .flatMap((reason) => {
        if (reason.kind === "session") return [];
        const magnet = byId.get(reason.inclusionId);
        return magnet?.kind ===
          (reason.kind === "repository" ? "git" : "folder")
          ? [magnet]
          : [];
      })
      .sort(pullOrder);
    const direct = reasons.find((r) => r.kind === "session");
    const coin: StageCoin = {
      sessionId: thread.sessionId,
      title: thread.name || "Conversation",
      latestAt: thread.latestAt,
      client: thread.sourceAiClient
        ? (CLIENTS[thread.sourceAiClient] ?? null)
        : null,
      weight: coinWeight(thread.eventCount),
      turns: Math.max(0, thread.eventCount ?? 0),
      age: coinAge(thread.latestAt, now),
      magnets: [...new Set(pulls.map((m) => m.id))],
      kept: !!direct,
      ...(direct && { keptBy: direct.inclusionId })
    };
    for (const id of coin.magnets) reached.set(id, reached.get(id)! + 1);
    const primary = coin.magnets[0];
    if (primary) resting.get(primary)!.push(coin);
    else if (coin.kept) pouch.push(coin);
    else unsorted.push(coin);
  }
  const clusters = magnets.map((magnet) => {
    const here = resting.get(magnet.id)!;
    return {
      magnet,
      ...rollPile(here, unrolled),
      reachedElsewhere: reached.get(magnet.id)! - here.length
    };
  });
  return {
    clusters,
    pouch: pouch.sort(newestFirst),
    unsorted: unsorted.sort(newestFirst),
    kinPile: rollPile([...pouch, ...unsorted], unrolled),
    total: threads.length
  };
}

/** Every coin resting at a cluster, rolled or loose. */
export const clusterCoins = (cluster: StageCluster) =>
  cluster.coins.concat(cluster.rolls.flatMap((roll) => roll.coins));

/** Every Conversation a magnet reaches, wherever its coin rests. */
export const reachedBy = (stage: ProjectStage, magnetId: string) =>
  stage.clusters
    .flatMap(clusterCoins)
    .filter((coin) => coin.magnets.includes(magnetId))
    .sort(newestFirst);

export type RemovalOutcome = {
  /** Shared: snap across to the next strongest magnet and stay. */
  snap: { coin: StageCoin; to: string }[];
  /** Kept: roll into the pouch and stay. */
  pouch: StageCoin[];
  /** Reached only through this Anchor: leave the Project. */
  leave: StageCoin[];
};

/** What removing an Anchor would do to the coins resting at it. Coins that
 * rest at a stronger magnet only lose a pip, so they are not listed. */
export function removalOutcome(
  stage: ProjectStage,
  magnetId: string
): RemovalOutcome {
  const outcome: RemovalOutcome = { snap: [], pouch: [], leave: [] };
  const cluster = stage.clusters.find((c) => c.magnet.id === magnetId);
  if (!cluster) return outcome;
  for (const coin of clusterCoins(cluster)) {
    const next = coin.magnets.find((id) => id !== magnetId);
    if (next) outcome.snap.push({ coin, to: next });
    else if (coin.kept) outcome.pouch.push(coin);
    else outcome.leave.push(coin);
  }
  return outcome;
}

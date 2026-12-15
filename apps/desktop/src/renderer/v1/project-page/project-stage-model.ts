import { deduplicatePersonalInventoryConversations } from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { packCoins, type CoinGroup } from "../coin/coin-groups.js";
import { coinAge, type CoinAge } from "../coin/coin-age.js";
import type { CoinClient } from "../coin/CoinArtwork.js";
import { conversationClient } from "../conversation/presentation.js";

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
  client: CoinClient;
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
export type CoinRoll = CoinGroup<StageCoin>;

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

export {
  LOOSE_COIN_LIMIT,
  CHEST_SIZE,
  ROLL_SIZE
} from "../coin/coin-groups.js";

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

export function compressCluster(
  coins: readonly StageCoin[],
  openChestId?: string,
  unrolled?: ReadonlySet<string>
) {
  return packCoins(coins, (coin) => coin.sessionId, openChestId, unrolled);
}

// Resolve overlapping memberships once, before either view packs its coins.
// Home joins these placements to sidebar rows, including pending drafts.
export function projectPlacements(project: DesktopProject) {
  const magnets = stageMagnets(project);
  const byId = new Map(magnets.map((m) => [m.id, m]));
  const placements = stageConversations(project).map((thread) => {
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
    return { thread, magnetIds: [...new Set(pulls.map((m) => m.id))], direct };
  });
  return { magnets, placements };
}

export function buildProjectStage(
  project: DesktopProject,
  now = new Date(),
  unrolled: ReadonlySet<string> = new Set(),
  openChestId?: string
): ProjectStage {
  const { magnets, placements } = projectPlacements(project);
  const resting = new Map<string, StageCoin[]>(magnets.map((m) => [m.id, []]));
  const reached = new Map<string, number>(magnets.map((m) => [m.id, 0]));
  const pouch: StageCoin[] = [];
  const unsorted: StageCoin[] = [];
  for (const { thread, magnetIds, direct } of placements) {
    const coin: StageCoin = {
      sessionId: thread.sessionId,
      title: thread.name || "Conversation",
      latestAt: thread.latestAt,
      client: conversationClient(thread.sourceAiClient).id,
      weight: coinWeight(thread.eventCount),
      turns: Math.max(0, thread.eventCount ?? 0),
      age: coinAge(thread.latestAt, now),
      magnets: magnetIds,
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
      ...compressCluster(here, openChestId, unrolled),
      reachedElsewhere: reached.get(magnet.id)! - here.length
    };
  });
  return {
    clusters,
    pouch: pouch.sort(newestFirst),
    unsorted: unsorted.sort(newestFirst),
    kinPile: compressCluster([...pouch, ...unsorted], openChestId, unrolled),
    total: placements.length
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

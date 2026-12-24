import { personalInventoryConversationKey } from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { coinAge } from "../coin/coin-age.js";
import { packCoins } from "../coin/coin-groups.js";
import { projectPlacements } from "../project-page/project-stage-model.js";
import {
  NO_PROJECT_ID,
  type SidebarProject,
  type SidebarConversation
} from "../project-sidebar-model.js";
import type { HomeConversation, HomeLooseConversation } from "./Home.js";

// A capture may already exist while its Project still lists the provisional
// execution. Use the capture for display and keep the original per-Project
// row for navigation, including when the provisional row came first.
export function homeInventory(groups: readonly SidebarProject[]) {
  const captures = new Map<string, SidebarConversation>();
  for (const group of groups)
    for (const row of group.conversations)
      for (const alias of row.aliases)
        if (alias !== row.key) captures.set(alias, row);

  const conversations = new Map<
    string,
    SidebarConversation & { projectIds: string[] }
  >();
  const origins = new Map<string, Map<string, SidebarConversation>>();
  for (const group of groups) {
    const rows = new Map<string, SidebarConversation>();
    origins.set(group.id, rows);
    for (const source of group.conversations) {
      const row = captures.get(source.key) ?? source;
      const previous = conversations.get(row.key);
      const latest =
        previous &&
        !(Date.parse(row.latestAt) > (Date.parse(previous.latestAt) || 0))
          ? previous
          : row;
      const projectIds = previous?.projectIds ?? [];
      if (group.managed && !rows.has(row.key)) projectIds.push(group.id);
      rows.set(row.key, source);
      conversations.set(row.key, {
        ...latest,
        projectIds,
        aliases: previous
          ? [...new Set([...previous.aliases, ...row.aliases])]
          : row.aliases
      });
    }
  }
  const loose = [...(origins.get(NO_PROJECT_ID) ?? [])]
    .filter(([key]) => !conversations.get(key)!.projectIds.length)
    .map(([, row]) => row);
  return {
    conversations: [...conversations.values()],
    loose,
    rowFor: (key: string, projectId = NO_PROJECT_ID) =>
      origins.get(projectId)?.get(key)
  };
}

export type ProjectCoin = HomeLooseConversation & {
  projectIds: readonly string[];
  turns: number;
  age: ReturnType<typeof coinAge>;
};

export function projectRows(
  conversations: readonly HomeConversation[] | undefined,
  now: number
) {
  const projects = new Map<string, ProjectCoin[]>();
  const date = new Date(now);
  for (const row of conversations ?? []) {
    if (!row.projectIds.length) continue;
    const coin: ProjectCoin = {
      ...row,
      title: row.title || "Conversation",
      latestAt: row.latestAt ?? "",
      age: coinAge(row.latestAt ?? "", date),
      turns: 18
    };
    for (const id of row.projectIds) {
      const members = projects.get(id) ?? [];
      members.push(coin);
      projects.set(id, members);
    }
  }
  return projects;
}

// Pack each Anchor independently, just like the full Project map. The
// foreground then takes the newest unrolled Conversations across all groups.
export function projectCollection(
  members: readonly ProjectCoin[],
  project: DesktopProject | undefined
) {
  const byKey = new Map<string, { group: string | null; turns: number }>();
  if (project) {
    for (const { thread, magnetIds, direct } of projectPlacements(project)
      .placements) {
      const placement = {
        group: magnetIds[0] ?? (direct ? null : "unknown"),
        turns: thread.eventCount
      };
      byKey.set(personalInventoryConversationKey(thread), placement);
      byKey.set("session:" + thread.sessionId, placement);
      for (const ref of thread.sourceReferences ?? [])
        byKey.set("session:" + ref.sessionId, placement);
    }
  }
  const groups = new Map<string | null, ProjectCoin[]>();
  for (const row of members) {
    const match = byKey.get(row.key) ?? byKey.get("session:" + row.sessionId);
    const group = match ? match.group : "unknown";
    const rows = groups.get(group) ?? [];
    rows.push(match ? { ...row, turns: match.turns } : row);
    groups.set(group, rows);
  }
  const piles = [...groups.values()].map((rows) =>
    packCoins(rows, (c) => c.key)
  );
  const coins = piles
    .flatMap((p) => p.coins)
    .sort(
      (a, b) =>
        (Date.parse(b.latestAt) || 0) - (Date.parse(a.latestAt) || 0) ||
        a.key.localeCompare(b.key)
    );
  return { coins, rolls: piles.flatMap((p) => p.rolls) };
}

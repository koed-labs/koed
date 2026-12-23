import { useMemo } from "react";
import { Activity, ArrowRight, Coins, Settings2, Wrench } from "lucide-react";
import { Button } from "@koed-labs/ui";
import { ClientHint } from "./ClientHint.js";
import { ClientIcon } from "../ClientIcon.js";
import { Pixelkin } from "../pixelkin/Pixelkin.js";
import { projectKinLook } from "../pixelkin/agent-kin.js";
import {
  formatHomeAgo,
  homeClientStatus,
  MODEL_UNAVAILABLE,
  type HomeClient,
  type HomeProjectEntry
} from "./home-model.js";
import type { HomeConversation, HomeProps } from "./Home.js";

const count = (n: number, label: string) =>
  `${n.toLocaleString()} ${label}${n === 1 ? "" : "s"}`;

// App supplies one row per Conversation, even when several Projects include it.
function activity(
  rows: readonly HomeConversation[],
  start: number,
  end: number,
  project?: HomeProjectEntry,
  client?: HomeClient
) {
  let total = 0;
  let latest: HomeConversation | undefined;
  let last = -Infinity;
  for (const row of rows) {
    if (project && !row.projectIds.includes(project.id)) continue;
    if (client && row.client !== client.id) continue;
    const at = Date.parse(row.latestAt ?? "");
    if (!project && !client && !(at >= start && at < end)) continue;
    total++;
    if (at > last) {
      last = at;
      latest = row;
    }
  }
  return { total, latest };
}

export function HomeOverview({
  home,
  recentUnassigned,
  project,
  client,
  now
}: {
  home: HomeProps;
  recentUnassigned: number;
  project: HomeProjectEntry | undefined;
  client: HomeClient | undefined;
  now: number;
}) {
  const {
    entries,
    conversations,
    looseConversations = [],
    activityReady = true
  } = home;
  const day = new Date(now);
  const start = day.setHours(0, 0, 0, 0);
  const end = day.setDate(day.getDate() + 1);
  const { total, latest } = useMemo(
    () =>
      activity(
        conversations ??
          looseConversations.map((row) => ({
            ...row,
            aliases: [],
            projectIds: []
          })),
        start,
        end,
        project,
        client
      ),
    [conversations, looseConversations, start, end, project, client]
  );
  if (project)
    return (
      <div className="v1-home-overview">
        <Pixelkin
          presentation="stage"
          motion="still"
          size={40}
          look={projectKinLook(project.id, project.kin, project.kinItems)}
        />
        <div className="v1-home-overview-copy">
          <div>
            <strong>{project.name}</strong>
            {activityReady && (
              <span>
                {count(total, "Conversation")} ·{" "}
                {count(project.anchorCount ?? 0, "Anchor")}
              </span>
            )}
          </div>
          {latest?.title && (
            <small title={latest.title}>Latest · {latest.title}</small>
          )}
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => home.onOpenProject(project.id)}
        >
          Open Project{" "}
          <ArrowRight className="v1-home-project-arrow" aria-hidden="true" />
        </Button>
      </div>
    );
  if (client) {
    const { action, reasons } = homeClientStatus(client);
    const ActionIcon = action ? Wrench : Settings2;
    const healthy = client.state === "connected" && !client.modelProblem;
    const loose = looseConversations.filter(
      (row) => row.client === client.id
    ).length;
    const detail =
      client.state !== "connected"
        ? client.label
        : client.modelProblem
          ? MODEL_UNAVAILABLE
          : latest?.latestAt
            ? `Last active ${formatHomeAgo(latest.latestAt, now)}`
            : client.label;
    return (
      <div className="v1-home-overview">
        <ClientIcon id={client.id} />
        <div className="v1-home-overview-copy">
          <div>
            <strong>{client.name}</strong>
            {activityReady && (
              <span>
                {count(total, "Conversation")} · {loose.toLocaleString()}{" "}
                unassigned
              </span>
            )}
          </div>
          <small title={detail}>{detail}</small>
        </div>
        {home.onOpenAiClient && (
          <ClientHint
            reasons={action ? reasons : []}
            trigger={
              <Button
                size={healthy ? "icon-sm" : "sm"}
                aria-label={
                  action
                    ? `${action} ${client.name}`
                    : `${client.name} settings`
                }
                title={healthy ? `${client.name} settings` : undefined}
                variant="outline"
                onClick={(event) =>
                  home.onOpenAiClient?.(client.id, event.currentTarget, action)
                }
              />
            }
          >
            <ActionIcon aria-hidden="true" />
            {action ?? (!healthy && "Client settings")}
          </ClientHint>
        )}
      </div>
    );
  }
  const active = entries.filter((entry) => {
    const at = Date.parse(entry.latestAt ?? "");
    return at >= start && at < end;
  }).length;
  return (
    <div className="v1-home-overview v1-home-today">
      <Activity aria-hidden="true" />
      {activityReady ? (
        <>
          <strong>Today</strong>
          <span>
            <b>{total.toLocaleString()}</b>{" "}
            {total === 1 ? "Conversation" : "Conversations"}
          </span>
          <span className="v1-home-today-projects">
            <b>{active.toLocaleString()}</b>{" "}
            {active === 1 ? "Project" : "Projects"}
          </span>
          <span className="v1-home-unassigned">
            <Coins aria-hidden="true" />
            {count(recentUnassigned, "recent conversation")} loose
          </span>
        </>
      ) : (
        <span>Loading loose conversations and today’s activity…</span>
      )}
    </div>
  );
}

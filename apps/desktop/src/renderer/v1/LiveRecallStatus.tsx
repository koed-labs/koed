import {
  Badge,
  ScrollArea,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab
} from "@koed-labs/ui";
import { Clock3, Folder, Globe } from "lucide-react";
import { useEffect, useState } from "react";
import type { LiveRecallSummary } from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../project-memory-ui.js";
import type { MarkdownPlatformAdapters } from "../markdown/SecureMarkdown.js";
import { RecallActivityCaller } from "./RecallActivityCaller.js";
import { recallDurationLabel } from "./recall-activity-model.js";
import { recallProjectLabel } from "./recall-project-label.js";

const statusLabel = {
  queued: "Queued",
  running: "Running",
  retrying: "Retrying",
  cancelling: "Cancelling"
} satisfies Record<LiveRecallSummary["status"], string>;

export function LiveRecallStatus({
  summary,
  projectIds,
  projects,
  adapters,
  loadingAnswer
}: {
  summary: LiveRecallSummary;
  projectIds: readonly string[] | null;
  projects: readonly DesktopProject[];
  adapters: MarkdownPlatformAdapters;
  loadingAnswer: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (loadingAnswer) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [loadingAnswer]);
  const elapsed = Math.max(0, now - Date.parse(summary.acceptedAt));
  return (
    <>
      <div className="recall-detail-meta">
        <Badge variant="outline" className="recall-outcome" role="status">
          <Clock3 aria-hidden="true" />
          {loadingAnswer ? "Loading answer…" : statusLabel[summary.status]}
        </Badge>
        <span>{recallDurationLabel(elapsed)} elapsed</span>
      </div>
      <Tabs className="recall-detail-tabs" defaultValue="caller">
        <TabsList aria-label="Memory Answer details">
          <TabsTab value="caller">Caller details</TabsTab>
        </TabsList>
        <TabsPanel value="caller">
          <ScrollArea className="recall-detail-panel-scroll">
            <div className="recall-detail-panel-content">
              <div className="recall-caller-details">
                <div
                  className="recall-scope compact"
                  role="group"
                  aria-label="Accepted scope"
                >
                  {projectIds ? (
                    projectIds.map((projectId) => (
                      <span className="recall-scope-chip" key={projectId}>
                        <Folder aria-hidden="true" />
                        {recallProjectLabel({ projectId }, projects) ??
                          "Project unavailable"}
                      </span>
                    ))
                  ) : (
                    <span className="recall-scope-chip">
                      <Globe aria-hidden="true" />
                      Global search
                    </span>
                  )}
                </div>
                <RecallActivityCaller summary={summary} adapters={adapters} />
              </div>
            </div>
          </ScrollArea>
        </TabsPanel>
      </Tabs>
    </>
  );
}

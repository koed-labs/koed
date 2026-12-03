import { useEffect, useState } from "react";
import { Badge, Button } from "@koed-labs/ui";
import { Folder, GitFork } from "lucide-react";
import { displayConversationTitle } from "@koed-labs/shared/conversation-title";
import type { PersonalSourceContextState } from "@koed-labs/shared";
import {
  personalInventoryConversationKey,
  type PersonalDesktopApi,
  type PersonalDesktopProjectThread
} from "@koed-labs/shared/personal-desktop";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { effective } from "../../views/personal/SourceContextCompare.js";
import { ConversationClientMark } from "../conversation/ConversationContent.js";
import { conversationClient } from "../conversation/presentation.js";
import { projectKinLook } from "../pixelkin/agent-kin.js";
import { Pixelkin } from "../pixelkin/Pixelkin.js";
import { sourceLabel } from "./source-label.js";
import {
  projectErrorMessage,
  type ConversationManagementTarget
} from "./use-organization-review.js";
import "./project-management.css";

export function ConversationTags({
  api,
  projects,
  thread,
  sourceProjectId,
  revision,
  busy,
  onProject,
  onContext
}: {
  api: PersonalDesktopApi | null;
  projects: readonly DesktopProject[];
  thread: PersonalDesktopProjectThread;
  sourceProjectId?: string;
  revision: number;
  busy?: boolean;
  onProject: (id: string) => void;
  onContext: (
    target: ConversationManagementTarget,
    axis: "git" | "folder"
  ) => void;
}) {
  const [context, setContext] = useState<PersonalSourceContextState>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const sessionId = thread.sessionId;
  const title = displayConversationTitle(thread.name) ?? "Conversation";
  const client = conversationClient(thread.sourceAiClient);
  const eventCount = thread.eventCount ?? 0;
  useEffect(() => {
    if (!sessionId || !api?.manageSourceContext) return;
    let current = true;
    setError("");
    void api
      .manageSourceContext({ action: "get", sessionId })
      .then((result) => {
        if (current && result.context.sessionId === sessionId)
          setContext(result.context);
      })
      .catch((cause) => {
        if (current) setError(projectErrorMessage(cause));
      });
    return () => {
      current = false;
    };
  }, [api, sessionId, revision, retry]);
  const target = sessionId
    ? {
        sessionId,
        title,
        sourceProjectId,
        deviceName: thread.originDevice?.name
      }
    : undefined;
  const memberships = projects.filter(
    (p) =>
      p.namedProject &&
      p.threads.some(
        (t) =>
          personalInventoryConversationKey(t) ===
          personalInventoryConversationKey(thread)
      )
  );
  const source = context?.sessionId === sessionId ? context : undefined;
  const git = source ? effective(source.git) : undefined;
  const folder = source ? effective(source.folder) : undefined;
  const gitName =
    git?.state === "known" ? (git.value.anchorDisplay ?? git.value.key) : null;
  const folderDescription =
    folder?.state === "known" ? sourceLabel(folder, projects) : null;
  const folderName =
    folder?.state === "known"
      ? (folder.value.normalizedPath.split(/[\\/]/).filter(Boolean).at(-1) ??
        folder.value.normalizedPath)
      : null;
  const emptyLabel = (axis: "git" | "folder") =>
    source?.sync?.[axis].state === "conflict"
      ? "Review conflict"
      : source?.sync?.[axis].state === "pending"
        ? "Pending"
        : "Add";
  return (
    <header className="v1-project-ui v1-conversation-header">
      <div className="v1-conversation-heading">
        <ConversationClientMark client={client} labelled />
        <div className="v1-conversation-title">
          <h1>{title}</h1>
          <p>
            {eventCount.toLocaleString()}{" "}
            {eventCount === 1 ? "event" : "events"}
          </p>
        </div>
      </div>
      {(memberships.length > 0 || source || error) && (
        <div className="v1-pm-tags" aria-label="Conversation tags" role="group">
          {memberships.map((p) => (
            <button
              type="button"
              key={p.id}
              onClick={() => onProject(p.id)}
              title={`Open ${p.name}`}
            >
              <Badge variant="outline">
                <Pixelkin
                  look={projectKinLook(p.id, p.namedProject?.kin, p.kinItems)}
                  size={20}
                  motion="still"
                />
                {p.name}
              </Badge>
            </button>
          ))}
          {source && target && (
            <>
              <button
                type="button"
                onClick={() => onContext(target, "git")}
                disabled={busy}
                title={gitName ?? "Assign Git Anchor"}
              >
                <Badge variant="outline">
                  <GitFork />
                  <span>Git Anchor</span>
                  {gitName ?? emptyLabel("git")}
                </Badge>
              </button>
              <button
                type="button"
                onClick={() => onContext(target, "folder")}
                disabled={busy}
                title={folderDescription ?? "Assign Folder"}
              >
                <Badge variant="outline">
                  <Folder />
                  <span>Folder</span>
                  {folderName ?? emptyLabel("folder")}
                </Badge>
              </button>
            </>
          )}
          {error && (
            <Button
              variant="ghost"
              size="xs"
              title={error}
              onClick={() => setRetry((v) => v + 1)}
            >
              Retry source tags
            </Button>
          )}
        </div>
      )}
    </header>
  );
}

import { useRef, useEffect } from "react";
import type { PersonalDesktopApi } from "@koed-labs/shared/personal-desktop";

type RecallResult = Awaited<
  ReturnType<NonNullable<PersonalDesktopApi["loadConversationRecall"]>>
>;
export type RecallLoader = NonNullable<
  PersonalDesktopApi["loadConversationRecall"]
>;
export type RecallBatch = {
  sessionIds: string;
  load: RecallLoader;
  revision: string;
  result: RecallResult | null;
};

export function ReadRecallBatch({
  sessionIds,
  projectId,
  load,
  revision,
  onRead
}: {
  sessionIds: string;
  projectId?: string;
  load: RecallLoader;
  revision: string;
  onRead: (batch: RecallBatch) => void;
}) {
  const latestRevision = useRef(revision);
  latestRevision.current = revision;
  useEffect(() => {
    const requestedRevision = latestRevision.current;
    let cancelled = false;
    const finish = (result: RecallResult | null) => {
      if (!cancelled)
        onRead({ sessionIds, load, revision: requestedRevision, result });
    };
    void load({
      sessionIds: sessionIds.split(","),
      ...(projectId && { projectId })
    }).then(finish, () => finish(null));
    return () => {
      cancelled = true;
    };
  }, [sessionIds, projectId, load, onRead]);
  return null;
}

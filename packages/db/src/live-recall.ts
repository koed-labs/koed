import {
  RECALL_CALLER_NAME_MAX_LENGTH,
  RECALL_CALLER_VERSION_MAX_LENGTH,
  RECALL_QUERY_MAX_LENGTH,
  authorizedPersonalSelectionSnapshot,
  liveRecallSummarySchema,
  recallCallerLabel,
  type EnvelopeEncryptionProvider,
  type LiveRecall,
  type LiveRecallSummary,
  type PersonalSelectionSnapshot
} from "@koed-labs/shared";
import type pg from "pg";
import {
  decryptAuthorizedEncryptedFieldPayloadsWithClient,
  encryptedFieldReferenceKey
} from "./encrypted-payload-repository.js";
import {
  personalRecallPredicate,
  recallMetadataSql
} from "./recall-activity-query.js";
import { recallScopeIndexFromSnapshot } from "./recall-activity-scope.js";
import type { ActorContext } from "./types.js";

type LiveRecallRow = {
  id: string;
  revision: string;
  question_id: string | null;
  created_at: Date;
  cursor_at: string;
  active: boolean;
  status: string;
  attempt_count: number;
  outcome: LiveRecall["tasks"][number]["outcome"];
};

const feedLimit = 100;
const pageSize = 100;

const snapshotReference = (row: LiveRecallRow) => ({
  sourceTable: "memory_answer_tasks" as const,
  sourceId: row.id,
  sourceColumn: "request_snapshot",
  revision: row.revision
});

const snapshotUnavailable = () =>
  Object.assign(new Error("Live Recall snapshot temporarily unavailable"), {
    statusCode: 503
  });

function liveSummary(
  row: LiveRecallRow,
  snapshot: object,
  target: PersonalSelectionSnapshot["target"]
): LiveRecallSummary {
  const request = snapshot as {
    input?: { query?: unknown; session_id?: unknown };
    caller?: { clientInfo?: { name?: unknown; version?: unknown } };
  };
  const query = request.input?.query;
  const sessionId = liveRecallSummarySchema.shape.sessionId.safeParse(
    target.kind === "projects"
      ? target.callerSessionId
      : request.input?.session_id
  );
  const callerVersion = recallCallerLabel(
    request.caller?.clientInfo?.version,
    RECALL_CALLER_VERSION_MAX_LENGTH
  );
  const status =
    row.status === "accepted"
      ? row.attempt_count > 0
        ? "retrying"
        : "queued"
      : row.status === "cancel_requested"
        ? "cancelling"
        : "running";
  return {
    query:
      typeof query === "string"
        ? query.slice(0, RECALL_QUERY_MAX_LENGTH)
        : null,
    ...(typeof query === "string" && query.length > RECALL_QUERY_MAX_LENGTH
      ? { queryTruncated: true }
      : {}),
    callerName: recallCallerLabel(
      request.caller?.clientInfo?.name,
      RECALL_CALLER_NAME_MAX_LENGTH
    ),
    ...(callerVersion ? { callerVersion } : {}),
    ...(sessionId.success && sessionId.data
      ? { sessionId: sessionId.data }
      : {}),
    acceptedAt: row.created_at.toISOString(),
    status
  };
}

export function createLiveRecallReader(
  pool: pg.Pool,
  provider?: EnvelopeEncryptionProvider
) {
  // The accepted selection is immutable. Cache only routing IDs, and still
  // check ownership and invalidation on every read.
  const routes = new Map<string, string[] | null>();
  return async (actor: ActorContext, taskId?: string): Promise<LiveRecall> => {
    const ownerUserId = actor.userId;
    const tasks: LiveRecall["tasks"] = [];
    if (!provider) return { ownerUserId, tasks };
    let cursor: LiveRecallRow | undefined;
    const included = new Set<string>();
    // Page through candidates until the feed has enough eligible recalls.
    // A short terminal tail catches recalls that finish between polls.
    while (tasks.length < feedLimit) {
      const { rows }: { rows: LiveRecallRow[] } =
        await pool.query<LiveRecallRow>(
          `with recent as (
        select id, question_id, created_at, status, attempt_count,
          status in ('accepted','running','cancel_requested') as active
        from memory_answer_tasks
        where owner_user_id = $1 and visibility = 'personal' and origin = 'mcp'
          and team_workspace_id is null and team_authorization is null
          and ($2::uuid is null or id = $2)
          and (status in ('accepted','running','cancel_requested')
            or (status = 'completed' and ($2 is not null or completed_at >= now() - interval '15 seconds'))
            or (status = 'failed' and ($2 is not null or failed_at >= now() - interval '15 seconds')))
      )
      select t.id, e.updated_at::text as revision, q.id as question_id,
        t.created_at, t.created_at::text as cursor_at, t.active, t.status, t.attempt_count,
        case when t.active then null
          when t.status = 'completed' and (${recallMetadataSql.outcome}) = 'found' then 'success'
          else 'failure' end as outcome
      from recent t
      join encrypted_field_payloads e on e.owner_user_id = $1 and e.source_id = t.id
        and e.source_table = 'memory_answer_tasks' and e.source_column = 'request_snapshot'
        and e.visibility = 'personal' and e.encryption_scope = 'personal' and e.invalidated_at is null
      left join memory_questions q on q.id = t.question_id and ${personalRecallPredicate}
      where ($3::uuid is null or (t.active, t.created_at, t.id) < ($4::boolean, $5::timestamptz, $3))
      order by t.active desc, t.created_at desc, t.id desc limit $6`,
          [
            ownerUserId,
            taskId ?? null,
            cursor?.id ?? null,
            cursor?.active ?? null,
            cursor?.cursor_at ?? null,
            pageSize
          ]
        );
      const candidates = rows.map((row) => {
        const key = `${ownerUserId}:${row.id}:${row.revision}`;
        return {
          row,
          key,
          cached: routes.get(key),
          reference: snapshotReference(row),
          includeSummary: taskId === row.id && row.active
        };
      });
      const snapshots = await decryptAuthorizedEncryptedFieldPayloadsWithClient(
        pool,
        actor,
        provider,
        candidates
          .filter(
            ({ cached, includeSummary }) =>
              cached === undefined || includeSummary
          )
          .map(({ reference }) => reference),
        { skipUnreadable: !taskId }
      ).catch((cause: unknown) => {
        if (taskId) throw snapshotUnavailable();
        throw cause;
      });
      for (const {
        row,
        key,
        cached,
        reference,
        includeSummary
      } of candidates) {
        if (included.has(row.id)) continue;
        let projectIds = cached;
        let summary: LiveRecallSummary | undefined;
        if (projectIds === undefined || includeSummary) {
          const payload = snapshots.get(encryptedFieldReferenceKey(reference));
          if (!payload) {
            // The snapshot existed when the task was read. It may have changed
            // between reads. Let the detail retry against current storage.
            if (taskId) throw snapshotUnavailable();
            continue;
          }
          const request = payload.plaintext;
          if (
            !request ||
            typeof request !== "object" ||
            !("selection" in request)
          )
            continue;
          try {
            const selection = authorizedPersonalSelectionSnapshot(
              request.selection,
              ownerUserId
            );
            const scope = recallScopeIndexFromSnapshot(ownerUserId, selection, {
              searchDomain: "unknown",
              projectId: null
            });
            // Missing, legacy, session and folder selections must never look global.
            projectIds =
              scope.kind === "global" && scope.provenance === "accepted"
                ? null
                : scope.kind === "projects"
                  ? scope.projectIds
                  : [];
            if (!routes.has(key)) {
              if (routes.size >= 256)
                routes.delete(routes.keys().next().value!);
              routes.set(key, projectIds);
            }
            // Do not retain question text in the routing cache.
            if (includeSummary)
              summary = liveSummary(row, request, selection.target);
          } catch {
            // Unsupported or unauthorized selections cannot supply live cues.
            continue;
          }
        }
        if (projectIds === null || projectIds.length) {
          tasks.push({
            id: row.id,
            projectIds,
            outcome: row.outcome,
            ...(taskId && row.question_id
              ? { questionId: row.question_id }
              : {}),
            ...(summary ? { summary } : {})
          });
          included.add(row.id);
          if (tasks.length === feedLimit) break;
        }
      }
      if (taskId || rows.length < pageSize) break;
      cursor = rows.at(-1);
    }
    return { ownerUserId, tasks };
  };
}

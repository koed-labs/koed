import {
  RECALL_CALLER_NAME_MAX_LENGTH,
  RECALL_CALLER_VERSION_MAX_LENGTH,
  RECALL_QUERY_MAX_LENGTH,
  liveRecallSummarySchema,
  recallCallerLabel,
  type EnvelopeEncryptionProvider,
  type LiveRecall,
  type LiveRecallSummary
} from "@koed-labs/shared";
import type pg from "pg";
import { decryptAuthorizedEncryptedFieldPayloadWithClient } from "./encrypted-payload-repository.js";
import {
  personalRecallPredicate,
  recallMetadataSql
} from "./recall-activity-query.js";
import { recallScopeIndex } from "./recall-activity-scope.js";
import type { ActorContext } from "./types.js";

type LiveRecallRow = {
  id: string;
  revision: string;
  question_id: string | null;
  created_at: Date;
  status: string;
  attempt_count: number;
  outcome: LiveRecall["tasks"][number]["outcome"];
};

function liveSummary(row: LiveRecallRow, snapshot: object): LiveRecallSummary {
  const request = snapshot as {
    input?: { query?: unknown; session_id?: unknown };
    caller?: { clientInfo?: { name?: unknown; version?: unknown } };
  };
  const query = request.input?.query;
  const sessionId = liveRecallSummarySchema.shape.sessionId.safeParse(
    request.input?.session_id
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
    // Retain a short tail so even a recall entirely between polls is visible.
    // Cancellation simply removes the task. A retry stays active under its ID.
    const result = await pool.query<LiveRecallRow>(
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
        order by active desc, created_at desc, id desc limit 100
      )
      select t.id, e.updated_at::text as revision, q.id as question_id,
        t.created_at, t.status, t.attempt_count,
        case when t.active then null
          when t.status = 'completed' and (${recallMetadataSql.outcome}) = 'found' then 'success'
          else 'failure' end as outcome
      from recent t
      join encrypted_field_payloads e on e.owner_user_id = $1 and e.source_id = t.id
        and e.source_table = 'memory_answer_tasks' and e.source_column = 'request_snapshot'
        and e.visibility = 'personal' and e.encryption_scope = 'personal' and e.invalidated_at is null
      left join memory_questions q on q.id = t.question_id and ${personalRecallPredicate}
      order by t.active desc, t.created_at desc, t.id desc`,
      [ownerUserId, taskId ?? null]
    );
    for (const row of result.rows) {
      const { id, revision, outcome, question_id } = row;
      const key = `${ownerUserId}:${id}:${revision}`;
      let projectIds = routes.get(key);
      let summary: LiveRecallSummary | undefined;
      const includeSummary = taskId === id && outcome === null;
      if (projectIds === undefined || includeSummary) {
        try {
          const payload =
            await decryptAuthorizedEncryptedFieldPayloadWithClient(
              pool,
              actor,
              provider,
              {
                sourceTable: "memory_answer_tasks",
                sourceId: id,
                sourceColumn: "request_snapshot"
              }
            );
          const request = payload?.plaintext;
          if (
            !request ||
            typeof request !== "object" ||
            !("selection" in request)
          )
            continue;
          if (projectIds === undefined) {
            const scope = recallScopeIndex(ownerUserId, request.selection, {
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
            if (routes.size >= 256) routes.delete(routes.keys().next().value!);
            routes.set(key, projectIds);
          }
          // Do not retain question text in the routing cache.
          if (includeSummary) summary = liveSummary(row, request);
        } catch {
          // An unreadable selection must not hide other Projects or guess a target.
          continue;
        }
      }
      if (projectIds === null || projectIds.length)
        tasks.push({
          id,
          projectIds,
          outcome,
          ...(taskId && question_id ? { questionId: question_id } : {}),
          ...(summary ? { summary } : {})
        });
    }
    return { ownerUserId, tasks };
  };
}

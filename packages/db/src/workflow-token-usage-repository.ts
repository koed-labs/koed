import { createHash } from "node:crypto";
import pg from "pg";
import type {
  ActorContext,
  ManagedConversationTokenUsageRecord,
  Visibility,
  WorkflowTokenUsageInput,
  WorkflowTokenUsageRecord,
  WorkflowTokenUsageRollupInput,
  WorkflowTokenUsageRollupRecord,
  WorkflowTokenUsageSourceReference,
  WorkflowTokenUsageSourceReferenceType
} from "./types.js";

export interface WorkflowTokenUsageRepository {
  recordWorkflowTokenUsage(
    actor: ActorContext,
    input: WorkflowTokenUsageInput
  ): Promise<WorkflowTokenUsageRecord>;
  listWorkflowTokenUsageRollups(
    actor: ActorContext,
    input?: WorkflowTokenUsageRollupInput
  ): Promise<WorkflowTokenUsageRollupRecord[]>;
  getLatestManagedConversationTokenUsage(
    actor: ActorContext,
    executionId: string
  ): Promise<ManagedConversationTokenUsageRecord | null>;
}

type ManagedConversationTokenUsageRow = {
  id: string;
  workflow_id: string;
  model: string | null;
  model_context_window: number | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_tokens: number | null;
  usage_source: string;
  usage_accuracy: string;
  usage_kind: string;
  metadata: Record<string, unknown>;
  observed_at: Date;
};

const mapManagedConversationTokenUsage = (
  row: ManagedConversationTokenUsageRow
): ManagedConversationTokenUsageRecord => ({
  id: row.id,
  executionId: row.workflow_id,
  model: row.model,
  modelContextWindow: row.model_context_window,
  inputTokens: row.input_tokens,
  cachedInputTokens: row.cached_input_tokens,
  outputTokens: row.output_tokens,
  reasoningOutputTokens: row.reasoning_output_tokens,
  totalTokens: row.total_tokens,
  usageSource: row.usage_source,
  usageAccuracy: row.usage_accuracy,
  usageKind: row.usage_kind,
  metadata: row.metadata,
  observedAt: row.observed_at.toISOString()
});

type WorkflowTokenUsageRow = {
  id: string;
  workflow_type: string;
  workflow_id: string | null;
  session_id: string | null;
  turn_id: string | null;
  conversation_item_id: string | null;
  model: string | null;
  usage_source: string;
  usage_accuracy: string;
  usage_kind: string;
  connector_client: string | null;
  tokenizer_package: string | null;
  tokenizer_encoding: string | null;
  tokenizer_model: string | null;
  tokenizer_exact_model_match: boolean | null;
  tokenizer_heuristic_fallback: boolean | null;
  tokenizer_version: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_tokens: number | null;
  usage_scope: string;
  created_at: Date;
};

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const mapWorkflowTokenUsage = (
  row: WorkflowTokenUsageRow
): WorkflowTokenUsageRecord => ({
  id: row.id,
  workflowType: row.workflow_type,
  workflowId: row.workflow_id,
  sessionId: row.session_id,
  turnId: row.turn_id,
  conversationItemId: row.conversation_item_id,
  model: row.model,
  usageSource: row.usage_source,
  usageAccuracy: row.usage_accuracy,
  usageKind: row.usage_kind,
  connectorClient: row.connector_client,
  tokenizerPackage: row.tokenizer_package,
  tokenizerEncoding: row.tokenizer_encoding,
  tokenizerModel: row.tokenizer_model,
  tokenizerExactModelMatch: row.tokenizer_exact_model_match,
  tokenizerHeuristicFallback: row.tokenizer_heuristic_fallback,
  tokenizerVersion: row.tokenizer_version,
  inputTokens: row.input_tokens,
  cachedInputTokens: row.cached_input_tokens,
  outputTokens: row.output_tokens,
  reasoningOutputTokens: row.reasoning_output_tokens,
  totalTokens: row.total_tokens,
  usageScope: row.usage_scope,
  createdAt: row.created_at.toISOString()
});

const validateWorkflowTokenUsageSources = async (
  db: pg.Pool | pg.PoolClient,
  ownerUserId: string,
  visibility: Visibility,
  usages: WorkflowTokenUsageInput[]
): Promise<void> => {
  if (!usages.some((u) => u.sessionId || u.turnId || u.conversationItemId))
    return;
  const {
    rows: [valid]
  } = await db.query<{ sessions: boolean; turns: boolean; items: boolean }>(
    `select
       bool_and(ref.session_id is null or s.id is not null) as sessions,
       bool_and(ref.turn_id is null or t.id is not null) as turns,
       bool_and(ref.item_id is null or ci.id is not null) as items
     from unnest($3::uuid[], $4::uuid[], $5::uuid[]) ref(session_id, turn_id, item_id)
     left join sessions s on s.id = ref.session_id
       and s.invalidated_at is null and s.visibility = $2::visibility_scope
       and s.owner_user_id = $1
     left join turns t on t.id = ref.turn_id
       and t.visibility = $2::visibility_scope and t.owner_user_id = $1
       and (ref.session_id is null or t.session_id = ref.session_id)
     left join conversation_items ci on ci.id = ref.item_id
       and ci.visibility = $2::visibility_scope and ci.owner_user_id = $1
       and (ref.session_id is null or ci.session_id = ref.session_id)
       and (ref.turn_id is null or ci.turn_id = ref.turn_id)`,
    [
      ownerUserId,
      visibility,
      usages.map((u) => u.sessionId ?? null),
      usages.map((u) => u.turnId ?? null),
      usages.map((u) => u.conversationItemId ?? null)
    ]
  );
  if (!valid?.sessions) throw new Error("Session not found or not visible");
  if (!valid.turns) throw new Error("Turn not found or not visible");
  if (!valid.items)
    throw new Error("Conversation item not found or not visible");
};

const workflowTokenUsageSourceReferences = (
  usage: WorkflowTokenUsageInput
): WorkflowTokenUsageSourceReference[] => {
  const references: WorkflowTokenUsageSourceReference[] = [
    ...(usage.sourceReferences ?? [])
  ];
  const add = (
    type: WorkflowTokenUsageSourceReferenceType,
    id: string | undefined
  ) => {
    if (id) {
      references.push({ type, id });
    }
  };
  add("question", usage.questionId);
  add("answer_job", usage.answerJobId);
  add("memory_answer_task", usage.memoryAnswerTaskId);
  add("lcm_node", usage.lcmNodeId);
  add("message", usage.messageId);
  add("tool_event", usage.toolEventId);
  add("memory_event", usage.memoryEventId);

  const unique = new Map<string, WorkflowTokenUsageSourceReference>();
  for (const reference of references) {
    unique.set(`${reference.type}:${reference.id}`, reference);
  }
  return [...unique.values()];
};

const validateUuidSourceReference = (
  reference: WorkflowTokenUsageSourceReference
) => {
  if (!uuidPattern.test(reference.id)) {
    throw new Error(`Invalid ${reference.type} source reference id`);
  }
};

const validateWorkflowTokenUsageSourceReferences = async (
  db: pg.Pool | pg.PoolClient,
  input: {
    ownerUserId: string | null;
    visibility: Visibility;
    usage: WorkflowTokenUsageInput;
    references: WorkflowTokenUsageSourceReference[];
  }
): Promise<void> => {
  for (const reference of input.references) {
    if (reference.type === "answer_job") {
      if (input.usage.workflowId !== reference.id) {
        throw new Error(
          "Answer job source reference must match workflowId for local answer jobs"
        );
      }
      continue;
    }

    validateUuidSourceReference(reference);
    if (reference.type === "memory_answer_task") {
      // This API accepts Personal credentials. Team task authority cannot be
      // inferred from ownership or from a deleted Workspace's null foreign key.
      let task = await db.query<{ question_id: string | null }>(
        `select question_id from memory_answer_tasks
          where id = $1 and owner_user_id = $2 and visibility = 'personal'
            and team_authorization is null and team_workspace_id is null
            and attempt_count > 0
          for share`,
        [reference.id, input.ownerUserId]
      );
      if (!task.rows[0])
        task = await db.query<{ question_id: string | null }>(
          `select question_id from memory_answer_task_usage_receipts
           where task_id=$1 and owner_user_id=$2
             and not exists(select 1 from memory_answer_tasks where id=$1)
           for share`,
          [reference.id, input.ownerUserId]
        );
      if (input.visibility !== "personal" || !task.rows[0]) {
        throw new Error(
          "Memory Answer task source reference not found or not authorized"
        );
      }
      if (
        input.references.some(
          (candidate) =>
            candidate.type === "question" &&
            candidate.id !== task.rows[0]!.question_id
        )
      ) {
        throw new Error(
          "Question source reference does not belong to Memory Answer task"
        );
      }
      // Completion can win the race with a late usage observation. Link it to
      // the existing question while holding the task lock through this write.
      if (
        task.rows[0]!.question_id &&
        !input.references.some((candidate) => candidate.type === "question")
      )
        input.references.push({
          type: "question",
          id: task.rows[0]!.question_id
        });
      continue;
    }
    const tableByType: Record<
      Exclude<
        WorkflowTokenUsageSourceReferenceType,
        "answer_job" | "memory_answer_task"
      >,
      string
    > = {
      question: "memory_questions",
      lcm_node: "memory_nodes",
      message: "messages",
      tool_event: "tool_events",
      memory_event: "memory_events"
    };
    const table = tableByType[reference.type];
    const invalidationFilter =
      reference.type === "question" ? "" : "and invalidated_at is null";
    const found = await db.query<{ id: string }>(
      `
        select id
        from ${table}
        where id = $1
          and visibility = $2::visibility_scope
          and owner_user_id = $3
          ${invalidationFilter}
        limit 1
      `,
      [reference.id, input.visibility, input.ownerUserId]
    );
    if (found.rowCount === 0) {
      throw new Error(
        `${reference.type} source reference not found or not visible`
      );
    }
  }
};

const insertUsageRows = (
  db: pg.Pool | pg.PoolClient,
  ownerUserId: string,
  rows: { input: WorkflowTokenUsageInput; idempotencyKey: string }[]
) => {
  const params: unknown[] = [];
  const tuples = rows.map(({ input, idempotencyKey }) => {
    const fields = [
      ownerUserId,
      input.visibility ?? "personal",
      input.workflowType,
      input.workflowId ?? null,
      input.sessionId ?? null,
      input.turnId ?? null,
      input.conversationItemId ?? null,
      input.sourceRuntime ?? null,
      input.sourceKind ?? null,
      input.sourceAdapterVersion ?? null,
      input.usageSource ?? "app_server",
      input.usageAccuracy ?? "provider_reported",
      input.usageKind ?? "turn_delta",
      input.connectorClient ?? null,
      input.tokenizerPackage ?? null,
      input.tokenizerEncoding ?? null,
      input.tokenizerModel ?? null,
      input.tokenizerExactModelMatch ?? null,
      input.tokenizerHeuristicFallback ?? null,
      input.tokenizerVersion ?? null,
      input.model ?? null,
      input.modelContextWindow ?? null,
      input.inputTokens ?? null,
      input.cachedInputTokens ?? null,
      input.outputTokens ?? null,
      input.reasoningOutputTokens ?? null,
      input.totalTokens ?? null,
      input.usageScope ?? "last",
      input.metadata ?? {},
      idempotencyKey,
      input.sourceHash ?? idempotencyKey
    ];
    return (
      "(" + fields.map((field) => "$" + params.push(field)).join(", ") + ")"
    );
  });
  return db.query<WorkflowTokenUsageRow>(
    `
    insert into workflow_token_usage (
      owner_user_id,
      visibility,
      workflow_type,
      workflow_id,
      session_id,
      turn_id,
      conversation_item_id,
      source_runtime,
      source_kind,
      source_adapter_version,
      usage_source,
      usage_accuracy,
      usage_kind,
      connector_client,
      tokenizer_package,
      tokenizer_encoding,
      tokenizer_model,
      tokenizer_exact_model_match,
      tokenizer_heuristic_fallback,
      tokenizer_version,
      model,
      model_context_window,
      input_tokens,
      cached_input_tokens,
      output_tokens,
      reasoning_output_tokens,
      total_tokens,
      usage_scope,
      metadata,
      idempotency_key,
      source_hash
    )
    values ${tuples.join(", ")}
    on conflict do nothing
    returning
      id, workflow_type, workflow_id, session_id, turn_id,
      conversation_item_id, model, usage_source, usage_accuracy,
      usage_kind, connector_client, tokenizer_package, tokenizer_encoding,
      tokenizer_model, tokenizer_exact_model_match,
      tokenizer_heuristic_fallback, tokenizer_version,
      input_tokens, cached_input_tokens,
      output_tokens, reasoning_output_tokens, total_tokens, usage_scope,
      created_at
`,
    params
  );
};

// Projection supplies deterministic identities and ordinary transcript sources.
// Extended references still need the normal per-record validation.
export const insertProjectedUsage = async (
  pool: pg.Pool,
  actor: ActorContext,
  usages: WorkflowTokenUsageInput[]
) => {
  const visibility = usages[0]?.visibility ?? "personal";
  const rows = usages.map((input) => {
    if (
      !input.idempotencyKey ||
      (input.visibility ?? "personal") !== visibility ||
      workflowTokenUsageSourceReferences(input).length
    ) {
      throw new Error("Token usage needs individual validation");
    }
    return { input, idempotencyKey: input.idempotencyKey };
  });
  await validateWorkflowTokenUsageSources(
    pool,
    actor.userId,
    visibility,
    usages
  );
  for (let i = 0; i < rows.length; i += 128) {
    const page = rows.slice(i, i + 128);
    const result = await insertUsageRows(pool, actor.userId, page);
    if (result.rowCount === page.length) continue;
    // As on the individual path, a conflict is a replay only if the
    // original usage is visible to this owner under the same key.
    const keys = [...new Set(page.map((row) => row.idempotencyKey))];
    const visible = await pool.query(
      `select distinct idempotency_key from workflow_token_usage
       where owner_user_id = $1 and visibility = $2::visibility_scope
         and idempotency_key = any($3::text[])`,
      [actor.userId, visibility, keys]
    );
    if (visible.rowCount !== keys.length)
      throw new Error("Token usage requires individual validation");
  }
};

export const createWorkflowTokenUsageRepository = (
  pool: pg.Pool
): WorkflowTokenUsageRepository => ({
  async recordWorkflowTokenUsage(actor, input) {
    const visibility = input.visibility ?? "personal";
    const ownerUserId = actor.userId;
    const sourceReferences = workflowTokenUsageSourceReferences(input);
    const idempotencyKey =
      input.idempotencyKey ??
      createHash("sha256")
        .update(
          JSON.stringify({
            workflowType: input.workflowType,
            workflowId: input.workflowId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            conversationItemId: input.conversationItemId,
            sourceReferences,
            usageScope: input.usageScope ?? "last",
            usageSource: input.usageSource ?? "app_server",
            usageAccuracy: input.usageAccuracy ?? "provider_reported",
            usageKind: input.usageKind ?? "turn_delta",
            model: input.model,
            totalTokens: input.totalTokens,
            inputTokens: input.inputTokens,
            outputTokens: input.outputTokens,
            cachedInputTokens: input.cachedInputTokens,
            reasoningOutputTokens: input.reasoningOutputTokens
          })
        )
        .digest("hex");
    const client = await pool.connect();
    try {
      await client.query("begin");
      await validateWorkflowTokenUsageSources(client, ownerUserId, visibility, [
        input
      ]);
      await validateWorkflowTokenUsageSourceReferences(client, {
        ownerUserId,
        visibility,
        usage: input,
        references: sourceReferences
      });
      const result = await insertUsageRows(client, ownerUserId, [
        { input, idempotencyKey }
      ]);
      const row =
        result.rows[0] ??
        (
          await client.query<WorkflowTokenUsageRow>(
            `
              select
                id, workflow_type, workflow_id, session_id, turn_id,
                conversation_item_id, model, usage_source, usage_accuracy,
                usage_kind, connector_client, tokenizer_package,
                tokenizer_encoding, tokenizer_model,
                tokenizer_exact_model_match, tokenizer_heuristic_fallback,
                tokenizer_version, input_tokens, cached_input_tokens,
                output_tokens, reasoning_output_tokens, total_tokens,
                usage_scope, created_at
              from workflow_token_usage
              where idempotency_key = $1
                and visibility = $2::visibility_scope
                and owner_user_id = $3
              limit 1
            `,
            [idempotencyKey, visibility, ownerUserId]
          )
        ).rows[0];
      if (!row) {
        throw Object.assign(
          new Error(
            "Duplicate token usage conflicts with data outside caller visibility"
          ),
          { statusCode: 409 }
        );
      }
      if (sourceReferences.length > 0) {
        await client.query(
          `
            insert into workflow_token_usage_source_references (
              workflow_token_usage_id,
              source_type,
              source_id
            )
            select $1::uuid, ref.source_type, ref.source_id
            from jsonb_to_recordset($2::jsonb) as ref(source_type text, source_id text)
            on conflict do nothing
          `,
          [
            row.id,
            JSON.stringify(
              sourceReferences.map((reference) => ({
                source_type: reference.type,
                source_id: reference.id
              }))
            )
          ]
        );
      }
      await client.query("commit");
      return mapWorkflowTokenUsage(row);
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  },

  async getLatestManagedConversationTokenUsage(actor, executionId) {
    const result = await pool.query<ManagedConversationTokenUsageRow>(
      `
        select
          id,
          workflow_id,
          model,
          model_context_window,
          input_tokens,
          cached_input_tokens,
          output_tokens,
          reasoning_output_tokens,
          total_tokens,
          usage_source,
          usage_accuracy,
          usage_kind,
          metadata,
          observed_at
        from workflow_token_usage
        where owner_user_id = $1
          and visibility = 'personal'
          and workflow_type = 'managed_conversation'
          and workflow_id = $2
        order by observed_at desc, created_at desc, id desc
        limit 1
      `,
      [actor.userId, executionId]
    );
    return result.rows[0]
      ? mapManagedConversationTokenUsage(result.rows[0])
      : null;
  },

  async listWorkflowTokenUsageRollups(actor, input = {}) {
    const groupBy = input.groupBy?.length ? input.groupBy : ["workflow"];
    const groupExpressions: Record<string, string> = {
      workflow: "workflow_type",
      model: "coalesce(model, 'unknown')",
      owner: "owner_user_id::text",
      project:
        "coalesce(s.project_override_id, s.automatic_project_id, s.metadata ->> 'projectId', s.cwd, wtu.metadata ->> 'projectId')",
      thread:
        "coalesce(s.external_session_id, wtu.metadata ->> 'appServerThreadId', wtu.metadata ->> 'executionThreadId', wtu.metadata ->> 'threadId', wtu.session_id::text)",
      connector:
        "coalesce(connector_client, source_kind, source_runtime::text)",
      accuracy: "usage_accuracy",
      date: "observed_at::date::text"
    };
    const selectedGroups = groupBy.filter((group) => groupExpressions[group]);
    const selectGroups = selectedGroups.map(
      (group) => `${groupExpressions[group]} as ${group}`
    );
    const groupSql = selectedGroups.map((group) => groupExpressions[group]);
    const estimateFilter = input.includeEstimates
      ? `and usage_accuracy in ('provider_reported', 'provider_partial', 'local_estimate')
         and usage_kind in ('turn_delta', 'estimate')`
      : `and usage_accuracy = 'provider_reported'
         and usage_kind = 'turn_delta'`;
    const rows = await pool.query<
      Record<string, string | null> & {
        row_count: string;
        input_tokens: string | null;
        cached_input_tokens: string | null;
        output_tokens: string | null;
        reasoning_output_tokens: string | null;
        total_tokens: string | null;
      }
    >(
      `
        select
          ${selectGroups.join(",\n          ")},
          count(*)::text as row_count,
          coalesce(sum(input_tokens), 0)::text as input_tokens,
          coalesce(sum(cached_input_tokens), 0)::text as cached_input_tokens,
          coalesce(sum(output_tokens), 0)::text as output_tokens,
          coalesce(sum(reasoning_output_tokens), 0)::text as reasoning_output_tokens,
          coalesce(sum(total_tokens), 0)::text as total_tokens
        from workflow_token_usage wtu
        left join sessions s on s.id = wtu.session_id
        where (
            wtu.visibility = 'personal'
            and wtu.owner_user_id = $1
          )
          ${estimateFilter}
          and ($2::timestamptz is null or wtu.observed_at >= $2)
          and ($3::timestamptz is null or wtu.observed_at < $3)
        group by ${groupSql.join(", ")}
        order by ${groupSql.join(", ")}
      `,
      [actor.userId, input.from ?? null, input.to ?? null]
    );
    return rows.rows.map((row) => {
      const group: Record<string, string | null> = {};
      for (const key of selectedGroups) {
        group[key] = row[key] ?? null;
      }
      return {
        group,
        rowCount: Number(row.row_count),
        inputTokens: Number(row.input_tokens ?? 0),
        cachedInputTokens: Number(row.cached_input_tokens ?? 0),
        outputTokens: Number(row.output_tokens ?? 0),
        reasoningOutputTokens: Number(row.reasoning_output_tokens ?? 0),
        totalTokens: Number(row.total_tokens ?? 0)
      };
    });
  }
});
